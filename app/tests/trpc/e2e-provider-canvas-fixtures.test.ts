import { retireProjectRemote } from "@/server/git/project-remotes";
import * as providerAccess from "@/server/integrations/access";
import { seedDeliveryFailures } from "@/server/e2e/delivery-failure-fixture";
import { integrationOutboxRouter } from "@/server/trpc/routers/integration-outbox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { createDocumentAsHuman } from "@/server/engine/documents";
import {
  users,
  uploads,
  integrationDeliveryAttachments,
  credentialAccounts,
  accounts,
  projects,
  accountIntegrations,
  accountIntegrationProjects,
  canvasImportRequests,
  canvasSyncRequests,
  documentBindings,
  documents,
  documentRevisions,
  externalIdentities,
  integrationActionReceipts,
  integrationDisclosureGrants,
  integrationOutbox,
  members,
  projectIntegrations,
  resultAttempts,
  resultReviews,
  slackCanvasBindingState,
  slackCanvasPublicationDocuments,
  slackCanvasPublishRequests,
  slackInstallationSecrets,
  taskChannels,
  taskAttachments,
  taskResults,
  tasks,
  integrationEntities,
  type IntegrationEntityAvailability,
} from "@/server/db/schema";
import {
  editSlackCanvasFixture,
  setSlackCanvasFixtureAvailability,
  setSlackCanvasFixtureDownloadDelay,
} from "@/server/integrations/provider-e2e-fixtures";
import {
  createEnvGatedSlackClient,
  controlEnvGatedSlackPostFault,
  controlEnvGatedSlackRootPostFault,
  resetEnvGatedSlackFake,
  registerEnvGatedSlackFakeBinding,
  inspectEnvGatedSlackCanvasEvidence,
  inspectEnvGatedSlackTestCanvasEvidence,
  inspectEnvGatedSlackFake,
  seedEnvGatedSlackHumanCanvas,
  SlackApiError,
} from "@/server/integrations/slack/client";
import { prepareResultDocumentPublicationChoices } from "@/server/engine/results/document-publication";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { runCoreResultCardPass, seedSlackReviewFixture } from "../helpers/slack-review-capability";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { attachFixtureRepository, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  seedExternalIdentity,
  seedSlackTaskChannel,
  seedSlackBinding,
  seedSlackIntegration,
  seedSlackProjectAccess,
} from "../helpers/slack";

function callerContext(db: TestDb, scaffold: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: `session-${scaffold.userId}`,
        userId: scaffold.userId,
        token: "test-token",
        expiresAt: new Date(now.getTime() + 86_400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: `${scaffold.userId}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

async function seedEditableCanvasFixture(db: TestDb, taskNumber: number) {
  const scaffold = await scaffoldTask(db, {
    taskNumber,
    taskSlug: `provider-canvas-${String(taskNumber)}`,
  });
  const slack = await seedSlackIntegration(db, scaffold, {
    integration: { externalWorkspaceId: `T_CANVAS_${String(taskNumber)}` },
  });
  const document = await createDocumentAsHuman(
    db,
    { projectId: scaffold.projectId, userId: scaffold.userId },
    {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Exact Canvas fixture",
      kind: GENERAL_DOCUMENT_KIND_NAME,
      body: "## Original\n\nProvider state must stay unchanged.",
      rationale: "Create the provider fixture.",
    },
  );
  resetEnvGatedSlackFake(slack.binding.id);
  const client = createEnvGatedSlackClient(slack.integration, slack.binding.id);
  const canvas = await client.canvasesCreate({
    title: "Exact Canvas fixture",
    document_content: {
      type: "markdown",
      markdown: "## Original\n\nProvider state must stay unchanged.",
    },
  });
  const entityId = `integration_entity_${ulid()}`;
  await db.insert(integrationEntities).values({
    id: entityId,
    accountId: scaffold.accountId,
    providerScopeId: slack.providerScopeId,
    accountIntegrationId: slack.integration.id,
    entityKind: "document",
    externalId: canvas.canvasId,
    availability: "available",
    cachedDisplayName: "Exact Canvas fixture",
  });
  await db.insert(documentBindings).values({
    id: `document_binding_${ulid()}`,
    accountId: scaffold.accountId,
    projectId: scaffold.projectId,
    documentId: document.id,
    accountIntegrationId: slack.integration.id,
    providerScopeId: slack.providerScopeId,
    integrationEntityId: entityId,
    projectIntegrationId: slack.binding.id,
    state: "live",
    creationProvenance: "e2e_fixture",
    lifecycleRevision: slack.integration.lifecycleRevision,
    bindingRevision: slack.binding.bindingRevision,
    projectBindingRevision: slack.binding.bindingRevision,
    documentBindingRevision: 0,
    createdByUserId: scaffold.userId,
  });
  return { scaffold, slack, document, entityId, canvasId: canvas.canvasId, client };
}

async function entityAvailability(
  db: TestDb,
  entityId: string,
): Promise<IntegrationEntityAvailability | null> {
  const [entity] = await db
    .select({ availability: integrationEntities.availability })
    .from(integrationEntities)
    .where(eq(integrationEntities.id, entityId));
  return entity?.availability ?? null;
}

describe("editable Canvas provider E2E fixture adapter", () => {
  beforeEach(() => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("arms a root before enqueue but binds only its proven task-channel marker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedEditableCanvasFixture(db, 947);
      const installation = fixture.slack.binding.id;
      const target = "exact-task-channel";
      const matches = vi.fn((marker: string) => Promise.resolve(marker === "unc-root:owned"));
      controlEnvGatedSlackRootPostFault(installation, target, {
        channel: "C_FIXTURE",
        mode: "hold_response",
        matches,
      });
      const post = (marker: string) =>
        fixture.client.chatPostMessage({
          channel: "C_FIXTURE",
          text: "Remote root",
          metadata: { event_type: "unc_outbox", event_payload: { marker } },
        });
      await post("unc-root:another-task");
      expect(controlEnvGatedSlackRootPostFault(installation, target).marker).toBeNull();
      let confirmed = false;
      const held = post("unc-root:owned").then((result) => {
        confirmed = true;
        return result;
      });
      await vi.waitFor(() => {
        expect(controlEnvGatedSlackRootPostFault(installation, target)).toMatchObject({
          marker: "unc-root:owned",
          fault: { waiting: 1 },
        });
      });
      expect(confirmed).toBe(false);
      expect(controlEnvGatedSlackRootPostFault(installation, target).posts).toHaveLength(1);
      expect(matches.mock.calls.map(([marker]) => marker)).toEqual([
        "unc-root:another-task",
        "unc-root:owned",
      ]);
      await post("unc-root:independent-next-task");
      expect(matches).toHaveBeenCalledTimes(2);
      controlEnvGatedSlackRootPostFault(installation, target, null);
      await expect(held).resolves.toHaveProperty("ts");
      controlEnvGatedSlackRootPostFault(installation, target, {
        channel: "C_FIXTURE",
        mode: "lose_response",
        matches: (marker) => Promise.resolve(marker === "unc-root:lost"),
      });
      await expect(post("unc-root:lost")).rejects.toMatchObject({ code: "timeout" });
      let readConfirmed = false;
      const read = fixture.client.conversationsHistory({ channel: "C_FIXTURE" }).then((result) => {
        readConfirmed = true;
        return result;
      });
      await vi.waitFor(() => {
        expect(controlEnvGatedSlackRootPostFault(installation, target).fault?.readWaiting).toBe(1);
      });
      expect(readConfirmed).toBe(false);
      const remote = controlEnvGatedSlackRootPostFault(installation, target).posts[0];
      controlEnvGatedSlackRootPostFault(installation, target, null);
      expect((await read).messages.some((message) => message.ts === remote?.ts)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("holds or loses only one immutable post marker and reset releases held responses", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedEditableCanvasFixture(db, 946);
      const installation = fixture.slack.integration.id;
      registerEnvGatedSlackFakeBinding(fixture.slack.binding.id, installation);
      const marker = "fixture-specific-operation";
      const options = {
        channel: "C_FIXTURE",
        text: "Real remote post",
        metadata: { event_type: "unc_outbox", event_payload: { marker } },
      };
      controlEnvGatedSlackPostFault(installation, marker, "hold_response");
      let confirmed = false;
      const held = fixture.client.chatPostMessage(options).then((result) => {
        confirmed = true;
        return result;
      });
      await vi.waitFor(() => {
        expect(controlEnvGatedSlackPostFault(installation, marker).fault?.waiting).toBe(1);
      });
      expect(confirmed).toBe(false);
      expect(controlEnvGatedSlackPostFault(installation, marker).posts).toHaveLength(1);
      await expect(
        fixture.client.chatPostMessage({
          ...options,
          metadata: { event_type: "unc_outbox", event_payload: { marker: "unrelated" } },
        }),
      ).resolves.toHaveProperty("ts");
      controlEnvGatedSlackPostFault(installation, marker, null);
      await expect(held).resolves.toHaveProperty("ts");
      controlEnvGatedSlackPostFault(installation, marker, "lose_response");
      await expect(fixture.client.chatPostMessage(options)).rejects.toMatchObject({
        code: "timeout",
      });
      expect(controlEnvGatedSlackPostFault(installation, marker)).toMatchObject({
        fault: { lost: 1, remaining: 0 },
      });
      expect(controlEnvGatedSlackPostFault(installation, marker).posts).toHaveLength(2);
      await expect(fixture.client.chatPostMessage(options)).resolves.toHaveProperty("ts");
      controlEnvGatedSlackPostFault(installation, marker, "hold_response");
      const resetHeld = fixture.client.chatPostMessage(options);
      await vi.waitFor(() => {
        expect(controlEnvGatedSlackPostFault(installation, marker).fault?.waiting).toBe(1);
      });
      resetEnvGatedSlackFake(installation);
      await expect(resetHeld).resolves.toHaveProperty("ts");
      vi.stubEnv("UNC_SLACK_FAKE", "0");
      expect(() => controlEnvGatedSlackPostFault(installation, marker, "lose_response")).toThrow(
        "test-only",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["project", "account"] as const)(
    "refuses cached get, exact revision and writes during %s deletion even with a busy or unavailable pull",
    async (owner) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seedEditableCanvasFixture(db, 940);
        const { documentRouter } = await import("@/server/trpc/routers/document");
        const caller = documentRouter.createCaller(callerContext(db, f.scaffold));
        const input = { projectId: f.scaffold.projectId, documentId: f.document.id };
        const [storedDocument] = await db
          .select()
          .from(documents)
          .where(eq(documents.id, f.document.id));
        const library = await caller.create({
          projectId: f.scaffold.projectId,
          placement: "library",
          title: "Library Canvas",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "Cached body",
          rationale: "Fixture",
        });
        if (owner === "project")
          await db
            .update(projects)
            .set({ canvasDeletionStartedAt: new Date() })
            .where(eq(projects.id, f.scaffold.projectId));
        else
          await db
            .update(accounts)
            .set({ deletionStartedAt: new Date() })
            .where(eq(accounts.id, f.scaffold.accountId));
        for (const state of ["live", "removed"] as const) {
          await db
            .update(documentBindings)
            .set({
              state,
              removedAt: state === "removed" ? new Date() : null,
              pullLeaseToken: "busy",
              pullLeaseExpiresAt: new Date(Date.now() + 600000),
            })
            .where(eq(documentBindings.integrationEntityId, f.entityId));
          await expect(caller.get(input)).rejects.toMatchObject({ code: "NOT_FOUND" });
          await expect(
            caller.revision({
              ...input,
              revisionId: storedDocument?.currentRevisionId ?? "missing",
            }),
          ).rejects.toMatchObject({ code: "NOT_FOUND" });
        }
        const [storedLibrary] = await db
          .select()
          .from(documents)
          .where(eq(documents.id, library.id));
        await expect(
          caller.get({ projectId: f.scaffold.projectId, documentId: library.id }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          caller.revision({
            projectId: f.scaffold.projectId,
            documentId: library.id,
            revisionId: storedLibrary?.currentRevisionId ?? "missing",
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          caller.create({
            projectId: f.scaffold.projectId,
            placement: "library",
            title: "Refused",
            kind: GENERAL_DOCUMENT_KIND_NAME,
            body: "Unsent",
            rationale: "Refused during deletion",
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("captures the Canvas revision after provider authority locks while preserving identity fences", async () => {
    const { db, pglite } = await createTestDatabase();
    const lock = providerAccess.lockProviderBindingContext;
    try {
      const fixture = await seedEditableCanvasFixture(db, 948);
      const authority = {
        accountId: fixture.scaffold.accountId,
        projectId: fixture.scaffold.projectId,
        documentId: fixture.document.id,
        actorUserId: fixture.scaffold.userId,
      };
      const changed = vi
        .spyOn(providerAccess, "lockProviderBindingContext")
        .mockImplementationOnce(async (tx, input) => {
          const context = await lock(tx, input);
          // Model an accept/pull revision committed between discovery and authority acquisition.
          await tx
            .update(documentBindings)
            .set({ documentBindingRevision: 1 })
            .where(eq(documentBindings.documentId, fixture.document.id));
          return context;
        });
      await expect(
        editSlackCanvasFixture(db, {
          ...authority,
          edit: { operation: "rename", title: "Current revision" },
        }),
      ).resolves.toEqual({ ok: true });
      expect(changed).toHaveBeenCalledOnce();
      changed.mockRestore();
      const stale = vi
        .spyOn(providerAccess, "lockProviderBindingContext")
        .mockImplementationOnce(async (tx, input) => {
          const context = await lock(tx, input);
          await tx
            .update(integrationEntities)
            .set({ availability: "unavailable" })
            .where(eq(integrationEntities.id, fixture.entityId));
          return context;
        });
      await expect(
        editSlackCanvasFixture(db, {
          ...authority,
          edit: { operation: "rename", title: "Must not write" },
        }),
      ).rejects.toMatchObject({ code: "provider_fixture_authority_stale" });
      stale.mockRestore();
      expect(
        (await fixture.client.canvasesDownloadHtml({ canvas_id: fixture.canvasId })).title,
      ).toBe("Current revision");
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses fake writes while unavailable and permits exact availability recovery", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedEditableCanvasFixture(db, 941);
      const authority = {
        accountId: fixture.scaffold.accountId,
        projectId: fixture.scaffold.projectId,
        documentId: fixture.document.id,
        actorUserId: fixture.scaffold.userId,
      };
      await expect(
        setSlackCanvasFixtureAvailability(db, { ...authority, availability: "unavailable" }),
      ).resolves.toEqual({ ok: true });
      await expect(
        editSlackCanvasFixture(db, {
          ...authority,
          edit: { operation: "rename", title: "Unauthorized provider edit" },
        }),
      ).rejects.toMatchObject({ code: "provider_fixture_target_missing" });
      await expect(
        setSlackCanvasFixtureDownloadDelay(db, { ...authority, delayMs: 800 }),
      ).rejects.toMatchObject({ code: "provider_fixture_target_missing" });

      await expect(
        setSlackCanvasFixtureAvailability(db, { ...authority, availability: "available" }),
      ).resolves.toEqual({ ok: true });
      await expect(
        setSlackCanvasFixtureAvailability(db, { ...authority, availability: "available" }),
      ).resolves.toEqual({ ok: true });
      expect(await entityAvailability(db, fixture.entityId)).toBe("available");

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const downloaded = await fixture.client.canvasesDownloadHtml({
        canvas_id: fixture.canvasId,
      });
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
      expect(downloaded.title).toBe("Exact Canvas fixture");
      expect(downloaded.html).not.toContain("Unauthorized provider edit");

      const wrongScope = editSlackCanvasFixture(db, {
        ...authority,
        projectId: `${fixture.scaffold.projectId}-other`,
        edit: { operation: "rename", title: "Cross-project edit" },
      });
      await expect(wrongScope).rejects.toMatchObject({
        code: "provider_fixture_target_missing",
      });
      await expect(wrongScope).rejects.not.toThrow(fixture.canvasId);
      await setSlackCanvasFixtureDownloadDelay(db, { ...authority, delayMs: 800 });
      await assertDownloadDelay(fixture);
    } finally {
      vi.useRealTimers();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("editable Canvas E2E routes", () => {
  beforeEach(() => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("maps unavailable fake writes to a nondisclosing miss and recovers availability", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedEditableCanvasFixture(db, 942);
      const caller = e2eRouter.createCaller(callerContext(db, fixture.scaffold));
      const target = {
        projectId: fixture.scaffold.projectId,
        documentId: fixture.document.id,
      };
      await expect(
        caller.setSlackFakeCanvasAvailability({ ...target, availability: "unavailable" }),
      ).resolves.toEqual({ ok: true });

      const editError = await caller
        .editSlackFakeCanvas({
          ...target,
          edit: { operation: "rename", title: "Leaked provider edit" },
        })
        .then(
          () => null,
          (error: Error) => error,
        );
      expect(editError).toMatchObject({ code: "NOT_FOUND", message: "Canvas not found" });
      expect(JSON.stringify(editError)).not.toContain(fixture.canvasId);
      expect(JSON.stringify(editError)).not.toContain(fixture.slack.integration.id);

      const delayError = await caller
        .setSlackFakeCanvasDownloadDelay({ ...target, delayMs: 800 })
        .then(
          () => null,
          (error: Error) => error,
        );
      expect(delayError).toMatchObject({ code: "NOT_FOUND", message: "Canvas not found" });
      expect(JSON.stringify(delayError)).not.toContain(fixture.canvasId);
      expect(JSON.stringify(delayError)).not.toContain(fixture.slack.binding.id);

      await expect(
        caller.setSlackFakeCanvasAvailability({ ...target, availability: "available" }),
      ).resolves.toEqual({ ok: true });
      await expect(
        caller.setSlackFakeCanvasAvailability({ ...target, availability: "available" }),
      ).resolves.toEqual({ ok: true });

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const downloaded = await fixture.client.canvasesDownloadHtml({
        canvas_id: fixture.canvasId,
      });
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
      expect(downloaded.title).toBe("Exact Canvas fixture");
      expect(downloaded.html).not.toContain("Leaked provider edit");

      const outsider = await scaffoldTask(db, {
        taskNumber: 943,
        taskSlug: "provider-canvas-outsider",
      });
      const outsiderCaller = e2eRouter.createCaller(callerContext(db, outsider));
      const scopeError = await outsiderCaller
        .editSlackFakeCanvas({
          ...target,
          edit: { operation: "rename", title: "Cross-account edit" },
        })
        .then(
          () => null,
          (error: Error) => error,
        );
      expect(scopeError).toMatchObject({ code: "NOT_FOUND", message: "Project not found" });
      expect(JSON.stringify(scopeError)).not.toContain(fixture.canvasId);
      expect(JSON.stringify(scopeError)).not.toContain(fixture.slack.integration.id);

      await expect(
        caller.editSlackFakeCanvas({
          projectId: fixture.scaffold.projectId,
          documentId: `${fixture.document.id}-other`,
          edit: { operation: "rename", title: "Wrong document" },
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Canvas not found" });
      await caller.setSlackFakeCanvasDownloadDelay({ ...target, delayMs: 800 });
      await assertDownloadDelay(fixture);
    } finally {
      vi.useRealTimers();
      await destroyTestDatabase(pglite);
    }
  });

  it("reads the bound Canvas and faults its edits by document", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const fixture = await seedEditableCanvasFixture(db, 944);
      const caller = e2eRouter.createCaller(callerContext(db, fixture.scaffold));
      const target = {
        projectId: fixture.scaffold.projectId,
        documentId: fixture.document.id,
      };
      await expect(caller.getSlackFakeCanvas(target)).resolves.toMatchObject({
        title: "Exact Canvas fixture",
        blocks: ["## Original", "Provider state must stay unchanged."],
        edits: 0,
        calls: { canvasesCreate: 1, canvasesEdit: 0 },
      });
      await expect(caller.slackFakeCanvasEditFault(target)).resolves.toBeNull();

      await expect(
        caller.slackFakeCanvasEditFault({
          ...target,
          fault: { mode: "lose_response", remaining: 1 },
        }),
      ).resolves.toEqual({ mode: "lose_response", remaining: 1, lost: 0, waiting: 0 });
      const lost = await fixture.client
        .canvasesEdit({
          canvas_id: fixture.canvasId,
          changes: [
            {
              operation: "insert_at_end",
              document_content: { type: "markdown", markdown: "Lost" },
            },
          ],
          maxRetries: 0,
        })
        .then(
          () => null,
          (error: Error) => error,
        );
      expect(lost).toBeInstanceOf(SlackApiError);
      expect(lost).toMatchObject({ code: "timeout" });
      expect((await caller.getSlackFakeCanvas(target)).blocks).toContain("Lost");
      await expect(caller.slackFakeCanvasEditFault(target)).resolves.toEqual({
        mode: "lose_response",
        remaining: 0,
        lost: 1,
        waiting: 0,
      });
      await fixture.client.canvasesEdit({
        canvas_id: fixture.canvasId,
        changes: [
          { operation: "insert_at_end", document_content: { type: "markdown", markdown: "Kept" } },
        ],
        maxRetries: 0,
      });

      await caller.slackFakeCanvasEditFault({ ...target, fault: { mode: "hold" } });
      let applied = false;
      const held = fixture.client
        .canvasesEdit({
          canvas_id: fixture.canvasId,
          changes: [
            {
              operation: "insert_at_end",
              document_content: { type: "markdown", markdown: "Held" },
            },
          ],
          maxRetries: 0,
        })
        .then(() => {
          applied = true;
        });
      await vi.waitFor(async () => {
        expect(await caller.slackFakeCanvasEditFault(target)).toMatchObject({ waiting: 1 });
      });
      expect(applied).toBe(false);
      expect((await caller.getSlackFakeCanvas(target)).blocks).not.toContain("Held");
      await expect(caller.slackFakeCanvasEditFault({ ...target, fault: null })).resolves.toBeNull();
      await held;
      const final = await caller.getSlackFakeCanvas(target);
      expect(final.blocks.slice(-3)).toEqual(["Lost", "Kept", "Held"]);
      expect(final.calls.canvasesEdit).toBe(3);
      expect(final.edits).toBe(3);

      await expect(
        caller.getSlackFakeCanvas({ ...target, documentId: `${fixture.document.id}-other` }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Canvas not found" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function assertDownloadDelay(fixture: Awaited<ReturnType<typeof seedEditableCanvasFixture>>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let settled = false;
  const download = fixture.client
    .canvasesDownloadHtml({ canvas_id: fixture.canvasId })
    .then((result) => {
      settled = true;
      return result;
    });
  try {
    await vi.advanceTimersByTimeAsync(799);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await download).title).toBe("Exact Canvas fixture");
    expect(settled).toBe(true);
  } finally {
    try {
      // Bounded to the fixture delay: PGlite arms its own interval timer
      // through the faked `setTimeout`, and running every timer re-arms it
      // forever.
      await vi.advanceTimersByTimeAsync(800);
      await download;
    } finally {
      vi.useRealTimers();
    }
  }
}

const HUMAN_WORKSPACE = "T12345678";
const HUMAN_USER = "U12345678";
const HUMAN_BOT = "U87654321";

async function seedHumanCanvasFixture(db: TestDb) {
  const scaffold = await scaffoldTask(db, { withWorker: false });
  const slack = await seedSlackIntegration(db, scaffold, {
    integration: { externalWorkspaceId: HUMAN_WORKSPACE, botUserId: HUMAN_BOT },
  });
  await seedExternalIdentity(db, scaffold, {
    workspaceId: HUMAN_WORKSPACE,
    externalUserId: HUMAN_USER,
  });
  resetEnvGatedSlackFake(slack.binding.id);
  const client = createEnvGatedSlackClient(slack.integration, slack.binding.id);
  const caller = e2eRouter.createCaller(callerContext(db, scaffold));
  const input = {
    projectId: scaffold.projectId,
    integrationId: slack.binding.id,
    namespace: "human-canvas-safety",
    workspaceId: HUMAN_WORKSPACE,
    canvasId: "F12345678",
    requesterExternalUserId: HUMAN_USER,
    title: "Human-authored Canvas",
    bodyHtml: "Human paragraph <strong>captured from Slack</strong>",
  };
  const target = {
    projectId: input.projectId,
    integrationId: input.integrationId,
    namespace: input.namespace,
    workspaceId: input.workspaceId,
    canvasId: input.canvasId,
  };
  return { scaffold, slack, client, caller, input, target };
}

async function assertNoHumanCanvasAppRows(db: TestDb) {
  expect(await db.select().from(documents)).toEqual([]);
  expect(await db.select().from(documentRevisions)).toEqual([]);
  expect(await db.select().from(canvasImportRequests)).toEqual([]);
  expect(await db.select().from(taskAttachments)).toEqual([]);
  expect(await db.select().from(documentBindings)).toEqual([]);
  expect(await db.select().from(integrationEntities)).toEqual([]);
  expect(await db.select().from(integrationActionReceipts)).toEqual([]);
  expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
  expect(await db.select().from(taskResults)).toEqual([]);
  expect(await db.select().from(resultAttempts)).toEqual([]);
  expect(await db.select().from(resultReviews)).toEqual([]);
  expect(await db.select().from(slackCanvasPublishRequests)).toEqual([]);
  expect(await db.select().from(slackCanvasPublicationDocuments)).toEqual([]);
  expect(await db.select().from(canvasSyncRequests)).toEqual([]);
  expect(await db.select().from(integrationOutbox)).toEqual([]);
}

describe("remote human Canvas fixture safety", () => {
  beforeEach(() => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    setSlackRoutingClientFactory();
  });

  it.each([
    { gate: "E2E_DB", value: "vitest" },
    { gate: "UNC_SLACK_FAKE", value: "0" },
  ])("requires $gate for seed and both inspectors", async ({ gate, value }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedHumanCanvasFixture(db);
      await f.caller.seedSlackHumanCanvas(f.input);
      vi.stubEnv(gate, value);
      expect(() =>
        seedEnvGatedSlackHumanCanvas(f.slack.integration.id, {
          accountId: f.scaffold.accountId,
          projectId: f.scaffold.projectId,
          bindingId: f.slack.binding.id,
          namespace: f.input.namespace,
          workspaceId: f.input.workspaceId,
          canvasId: f.input.canvasId,
          requesterUserId: f.scaffold.userId,
          requesterExternalUserId: HUMAN_USER,
          botUserId: HUMAN_BOT,
          title: f.input.title,
          bodyHtml: f.input.bodyHtml,
        }),
      ).toThrow("capstone-test-only");
      expect(() =>
        inspectEnvGatedSlackCanvasEvidence(f.slack.integration.id, f.input.canvasId),
      ).toThrow("capstone-test-only");
      vi.stubEnv("NODE_ENV", "test");
      if (gate === "E2E_DB") {
        expect(
          inspectEnvGatedSlackTestCanvasEvidence(f.slack.integration.id, f.input.canvasId),
        ).toMatchObject({ exists: true, creates: 0 });
      } else {
        expect(() =>
          inspectEnvGatedSlackTestCanvasEvidence(f.slack.integration.id, f.input.canvasId),
        ).toThrow("Slack Canvas test evidence is test-only");
      }
      await expect(f.caller.seedSlackHumanCanvas(f.input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(f.caller.getSlackHumanCanvasState(f.target)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        f.caller.getCanvasMirrorState({
          projectId: f.scaffold.projectId,
          taskId: f.scaffold.taskId,
          integrationId: f.slack.binding.id,
          documentId: "missing-document",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await assertNoHumanCanvasAppRows(db);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reads test-only Canvas evidence outside an e2e server without changing remote state", async () => {
    const { db, pglite } = await createTestDatabase();
    let installationId: string | null = null;
    try {
      const f = await seedHumanCanvasFixture(db);
      installationId = f.slack.integration.id;
      vi.stubEnv("NODE_ENV", "test");
      vi.stubEnv("E2E_DB", "vitest");
      expect(f.slack.binding.accountIntegrationId).toBe(f.slack.integration.id);
      registerEnvGatedSlackFakeBinding(f.slack.binding.id, f.slack.integration.id);
      // Only the peer's real methods create this remote object and its grants;
      // no human seed, app binding, app receipt or accepted outcome is inserted.
      const client = createEnvGatedSlackClient(f.slack.integration, f.slack.binding.id);
      const { canvasId } = await client.canvasesCreate({
        title: "Read-only test evidence",
        document_content: { type: "markdown", markdown: "Peer-owned remote body." },
      });
      await client.canvasesAccessSet({
        canvas_id: canvasId,
        user_ids: [HUMAN_USER],
        access_level: "write",
      });
      const expected = {
        exists: true,
        creates: 1,
        edits: 0,
        reads: 0,
        infoReads: 0,
        deletes: 0,
        accessCalls: [
          {
            operation: "set",
            principal: { kind: "user", id: HUMAN_USER },
            accessLevel: "write",
          },
        ],
        grantedPrincipals: [{ principal: { kind: "user", id: HUMAN_USER }, accessLevel: "write" }],
      };
      const read = () => inspectEnvGatedSlackTestCanvasEvidence(f.slack.integration.id, canvasId);
      expect(read()).toEqual(expected);
      expect(inspectEnvGatedSlackTestCanvasEvidence(f.slack.binding.id, canvasId)).toEqual(
        expected,
      );
      expect(() => inspectEnvGatedSlackCanvasEvidence(f.slack.integration.id, canvasId)).toThrow(
        "capstone-test-only",
      );

      const projection = read();
      if (!projection) throw new Error("test Canvas evidence missing");
      const accessCall = projection.accessCalls[0];
      const grant = projection.grantedPrincipals[0];
      if (!accessCall || !grant) throw new Error("test Canvas grant evidence missing");
      projection.exists = false;
      projection.creates = 99;
      accessCall.principal.id = "U_MUTATED_CALL";
      accessCall.accessLevel = "read";
      grant.principal.id = "U_MUTATED_GRANT";
      grant.accessLevel = "read";
      projection.accessCalls.length = 0;
      projection.grantedPrincipals.length = 0;
      expect(read()).toEqual(expected);

      const missingInstallation = `missing-installation-${ulid()}`;
      const missingCanvas = `F_MISSING_${ulid()}`;
      const beforeUnknown = inspectEnvGatedSlackFake(f.slack.integration.id);
      // Observe only these synchronous lookups, then restore before assertions.
      // A lazy allocation in either fake map must not turn an unknown read into a write.
      const unknown = (() => {
        const writes = vi.spyOn(Map.prototype, "set");
        try {
          const results = [
            inspectEnvGatedSlackTestCanvasEvidence(missingInstallation, canvasId),
            inspectEnvGatedSlackTestCanvasEvidence(f.slack.integration.id, missingCanvas),
          ];
          return {
            results,
            allocatedUnknown: writes.mock.calls.some(
              ([key]) => key === missingInstallation || key === missingCanvas,
            ),
          };
        } finally {
          writes.mockRestore();
        }
      })();
      expect(unknown).toEqual({ results: [null, null], allocatedUnknown: false });
      expect(inspectEnvGatedSlackFake(f.slack.integration.id)).toEqual(beforeUnknown);
      expect(read()).toEqual(expected);

      await client.canvasesAccessDelete({ canvas_id: canvasId, user_ids: [HUMAN_USER] });
      expect(read()).toEqual({
        ...expected,
        grantedPrincipals: [],
        accessCalls: [
          ...expected.accessCalls,
          {
            operation: "delete",
            principal: { kind: "user", id: HUMAN_USER },
            accessLevel: null,
          },
        ],
      });
      await assertNoHumanCanvasAppRows(db);
    } finally {
      if (installationId !== null) resetEnvGatedSlackFake(installationId);
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { fake: undefined, nodeEnv: "test", databaseMode: "postgres" },
    { fake: "0", nodeEnv: "test", databaseMode: "pglite" },
    { fake: "1", nodeEnv: "production", databaseMode: "pglite" },
    { fake: "1", nodeEnv: "development", databaseMode: "pglite" },
  ] as const)(
    "denies test-only evidence with fake=$fake NODE_ENV=$nodeEnv E2E_DB=$databaseMode",
    ({ fake, nodeEnv, databaseMode }) => {
      vi.stubEnv("UNC_SLACK_FAKE", fake);
      vi.stubEnv("NODE_ENV", nodeEnv);
      vi.stubEnv("E2E_DB", databaseMode);
      expect(() =>
        inspectEnvGatedSlackTestCanvasEvidence("unknown-installation", "F_UNKNOWN"),
      ).toThrow("Slack Canvas test evidence is test-only");
    },
  );

  it("requires authentication, current account admin and the exact mapped session human", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedHumanCanvasFixture(db);
      const anonymous = e2eRouter.createCaller({ ...callerContext(db, f.scaffold), session: null });
      await expect(anonymous.seedSlackHumanCanvas(f.input)).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
      await expect(anonymous.getSlackHumanCanvasState(f.target)).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
      const mirrorTarget = {
        projectId: f.scaffold.projectId,
        taskId: f.scaffold.taskId,
        integrationId: f.slack.binding.id,
        documentId: "missing-document",
      };
      await expect(anonymous.getCanvasMirrorState(mirrorTarget)).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
      await db
        .update(members)
        .set({ role: "member" })
        .where(eq(members.id, f.scaffold.membershipId));
      await expect(f.caller.seedSlackHumanCanvas(f.input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(f.caller.getSlackHumanCanvasState(f.target)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(f.caller.getCanvasMirrorState(mirrorTarget)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await db
        .update(members)
        .set({ role: "admin" })
        .where(eq(members.id, f.scaffold.membershipId));
      const other = await scaffoldTask(db, { withWorker: false });
      const outsider = e2eRouter.createCaller(callerContext(db, other));
      await expect(outsider.seedSlackHumanCanvas(f.input)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await expect(outsider.getSlackHumanCanvasState(f.target)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await db.insert(members).values({
        id: ulid(),
        organizationId: f.scaffold.accountId,
        userId: other.userId,
        role: "admin",
        createdAt: new Date(),
      });
      await seedExternalIdentity(db, f.scaffold, {
        workspaceId: HUMAN_WORKSPACE,
        externalUserId: "U33333333",
        userId: other.userId,
      });
      for (const requesterExternalUserId of ["U33333333", "U44444444", HUMAN_BOT]) {
        await expect(
          f.caller.seedSlackHumanCanvas({ ...f.input, requesterExternalUserId }),
        ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Fixture human not found" });
      }
      const ownMapping = and(
        eq(externalIdentities.userId, f.scaffold.userId),
        eq(externalIdentities.externalWorkspaceId, HUMAN_WORKSPACE),
      );
      await db.update(externalIdentities).set({ externalUserId: HUMAN_BOT }).where(ownMapping);
      await expect(
        f.caller.seedSlackHumanCanvas({ ...f.input, requesterExternalUserId: HUMAN_BOT }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", message: "Fixture human not found" });
      await db.update(externalIdentities).set({ externalUserId: HUMAN_USER }).where(ownMapping);
      expect(
        inspectEnvGatedSlackCanvasEvidence(f.slack.integration.id, f.input.canvasId),
      ).toBeNull();
      await f.caller.seedSlackHumanCanvas(f.input);
      const otherActor = e2eRouter.createCaller(
        callerContext(db, { ...f.scaffold, userId: other.userId }),
      );
      await expect(
        otherActor.seedSlackHumanCanvas({ ...f.input, requesterExternalUserId: "U33333333" }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(otherActor.getSlackHumanCanvasState(f.target)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await db
        .delete(externalIdentities)
        .where(
          and(
            eq(externalIdentities.userId, f.scaffold.userId),
            eq(externalIdentities.externalUserId, HUMAN_USER),
          ),
        );
      await expect(f.caller.seedSlackHumanCanvas(f.input)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await assertNoHumanCanvasAppRows(db);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks enabled healthy accessible installation and project binding before fake access", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedHumanCanvasFixture(db);
      await f.caller.seedSlackHumanCanvas(f.input);
      const installation = eq(accountIntegrations.id, f.slack.integration.id);
      const binding = eq(projectIntegrations.id, f.slack.binding.id);
      const secrets = eq(slackInstallationSecrets.accountIntegrationId, f.slack.integration.id);
      const refuses = async () => {
        await expect(f.caller.seedSlackHumanCanvas(f.input)).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        await expect(f.caller.getSlackHumanCanvasState(f.target)).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      };
      await db
        .update(accountIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "disconnected" })
        .where(installation);
      await refuses();
      await db
        .update(accountIntegrations)
        .set({ disabledAt: null, disabledReason: null })
        .where(installation);
      await db
        .update(projectIntegrations)
        .set({ disabledAt: new Date(), disabledReason: "disconnected" })
        .where(binding);
      await refuses();
      await db
        .update(projectIntegrations)
        .set({ disabledAt: null, disabledReason: null })
        .where(binding);
      await db.update(slackInstallationSecrets).set({ healthError: "invalid_auth" }).where(secrets);
      await refuses();
      await db
        .update(slackInstallationSecrets)
        .set({ healthError: null, healthCheckedAt: null })
        .where(secrets);
      await refuses();
      await db.update(slackInstallationSecrets).set({ healthCheckedAt: new Date() }).where(secrets);
      await db
        .update(accountIntegrations)
        .set({ teardownPendingAt: new Date() })
        .where(installation);
      await refuses();
      await db.update(accountIntegrations).set({ teardownPendingAt: null }).where(installation);
      await db.update(projectIntegrations).set({ teardownPendingAt: new Date() }).where(binding);
      await refuses();
      await db.update(projectIntegrations).set({ teardownPendingAt: null }).where(binding);
      const [access] = await db
        .delete(accountIntegrationProjects)
        .where(
          and(
            eq(accountIntegrationProjects.accountIntegrationId, f.slack.integration.id),
            eq(accountIntegrationProjects.projectId, f.scaffold.projectId),
          ),
        )
        .returning();
      if (!access) throw new Error("fixture project access missing");
      await refuses();
      await db.insert(accountIntegrationProjects).values(access);
      await expect(f.caller.seedSlackHumanCanvas(f.input)).resolves.toMatchObject({
        created: false,
      });
      await assertNoHumanCanvasAppRows(db);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects malformed identifiers, namespace, title controls and UTF-8 byte overflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedHumanCanvasFixture(db);
      const invalid = [
        { workspaceId: "T_SHORT" },
        { workspaceId: "T1234567890123" },
        { canvasId: "F_SHORT" },
        { canvasId: "C12345678" },
        { requesterExternalUserId: "U_SHORT" },
        { requesterExternalUserId: "B12345678" },
        { namespace: "../other" },
        { namespace: "Upper" },
        { namespace: "a".repeat(65) },
        { namespace: "" },
        { title: "" },
        { title: "a".repeat(161) },
        { title: "control\u0000title" },
        { title: "control\ntitle" },
        { title: "control\u007ftitle" },
        { bodyHtml: "" },
        { bodyHtml: "a".repeat(128001) },
        { bodyHtml: "😀".repeat(32001) },
      ];
      for (const patch of invalid) {
        await expect(f.caller.seedSlackHumanCanvas({ ...f.input, ...patch })).rejects.toMatchObject(
          { code: "BAD_REQUEST" },
        );
      }
      const callerControlledAccount = { ...f.input, accountId: f.scaffold.accountId };
      await expect(f.caller.seedSlackHumanCanvas(callerControlledAccount)).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(
        inspectEnvGatedSlackCanvasEvidence(f.slack.integration.id, f.input.canvasId),
      ).toBeNull();
      await expect(
        f.caller.seedSlackHumanCanvas({
          ...f.input,
          title: "a".repeat(160),
          namespace: "a".repeat(64),
          bodyHtml: "😀".repeat(32000),
        }),
      ).resolves.toMatchObject({ created: true });
      await assertNoHumanCanvasAppRows(db);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("seeds only a human remote object and preserves edits across exact retries and scope conflicts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedHumanCanvasFixture(db);
      await expect(f.caller.seedSlackHumanCanvas(f.input)).resolves.toEqual({
        created: true,
        canvasId: f.input.canvasId,
        permalink: `https://slack.com/docs/${HUMAN_WORKSPACE}/${f.input.canvasId}`,
      });
      await assertNoHumanCanvasAppRows(db);
      const info = await f.client.filesInfoCanvas({ file: f.input.canvasId });
      expect(info).toMatchObject({
        user: HUMAN_USER,
        canvasCreatorId: HUMAN_USER,
        usersWithFileAccess: [
          { userId: HUMAN_USER, access: "owner" },
          { userId: HUMAN_BOT, access: "write" },
        ],
      });
      await f.client.canvasesEdit({
        canvas_id: f.input.canvasId,
        changes: [
          {
            operation: "rename",
            title_content: { type: "markdown", markdown: "Remote human edit" },
          },
        ],
      });
      await f.client.canvasesEdit({
        canvas_id: f.input.canvasId,
        changes: [
          {
            operation: "replace",
            document_content: { type: "markdown", markdown: "Remote body edit" },
          },
        ],
      });
      await expect(f.caller.seedSlackHumanCanvas(f.input)).resolves.toMatchObject({
        created: false,
      });
      const edited = await f.client.canvasesDownloadHtml({ canvas_id: f.input.canvasId });
      expect(edited.title).toBe("Remote human edit");
      expect(edited.html).toContain("Remote body edit");
      expect(edited.html).not.toContain("captured from Slack");
      for (const patch of [
        { namespace: "other-run" },
        { title: "different seed" },
        { bodyHtml: "different bytes" },
      ]) {
        await expect(f.caller.seedSlackHumanCanvas({ ...f.input, ...patch })).rejects.toMatchObject(
          { code: "CONFLICT" },
        );
      }
      const otherProject = await scaffoldTask(db, {
        accountId: f.scaffold.accountId,
        userId: f.scaffold.userId,
        withWorker: false,
      });
      const otherSlack = await seedSlackIntegration(db, otherProject, {
        integration: { externalWorkspaceId: "T22222222", botUserId: "U22222222" },
      });
      await seedSlackProjectAccess(db, f.slack.integration, otherProject.projectId);
      const sameInstallationBinding = await seedSlackBinding(db, otherProject, f.slack.integration);
      await expect(
        f.caller.seedSlackHumanCanvas({
          ...f.input,
          projectId: otherProject.projectId,
          integrationId: sameInstallationBinding.id,
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      await expect(
        f.caller.getSlackHumanCanvasState({
          ...f.target,
          projectId: otherProject.projectId,
          integrationId: sameInstallationBinding.id,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      for (const patch of [
        { projectId: otherProject.projectId },
        { integrationId: otherSlack.binding.id },
        { workspaceId: "T22222222" },
      ]) {
        await expect(f.caller.seedSlackHumanCanvas({ ...f.input, ...patch })).rejects.toMatchObject(
          { code: "NOT_FOUND" },
        );
        await expect(
          f.caller.getSlackHumanCanvasState({ ...f.target, ...patch }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      await expect(
        f.caller.getSlackHumanCanvasState({ ...f.target, namespace: "other-run" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await assertNoHumanCanvasAppRows(db);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps per-Canvas access evidence isolated, filters hidden principals and retains deletion history", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedHumanCanvasFixture(db);
      await f.caller.seedSlackHumanCanvas(f.input);
      const otherOwner = await scaffoldTask(db, { withWorker: false });
      const second = { ...f.input, canvasId: "F22222222", namespace: "second-human" };
      await f.caller.seedSlackHumanCanvas(second);
      await db.insert(taskChannels).values([
        {
          taskId: f.scaffold.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: "visible",
          coordinates: {
            installationId: f.slack.integration.id,
            channel: "C12345678",
            thread_ts: "1700000000.001000",
          },
        },
        {
          taskId: f.scaffold.taskId,
          provider: "slack",
          kind: "thread",
          logicalKey: "hidden",
          privacy: "private",
          ownerUserId: otherOwner.userId,
          coordinates: {
            installationId: f.slack.integration.id,
            channel: "C99999999",
            thread_ts: "1700000000.002000",
          },
        },
      ]);
      for (const channel of ["C12345678", "C99999999"]) {
        await f.client.canvasesAccessSet({
          canvas_id: f.input.canvasId,
          channel_ids: [channel],
          access_level: "write",
        });
      }
      for (const user of [HUMAN_USER, "U99999999"]) {
        await f.client.canvasesAccessSet({
          canvas_id: f.input.canvasId,
          user_ids: [user],
          access_level: "read",
        });
      }
      const visible = await f.caller.getSlackHumanCanvasState(f.target);
      expect(visible.accessCalls.map((call) => call.principal.id)).toEqual([
        "C12345678",
        HUMAN_USER,
      ]);
      expect(visible.grantedPrincipals.map((grant) => grant.principal.id)).toEqual([
        "C12345678",
        HUMAN_USER,
      ]);
      for (const secret of [
        "C99999999",
        "U99999999",
        f.slack.integration.botToken,
        f.slack.integration.signingSecret,
        f.slack.integration.id,
        f.slack.binding.id,
      ])
        expect(JSON.stringify(visible)).not.toContain(secret);
      const untouched = await f.caller.getSlackHumanCanvasState({
        ...f.target,
        canvasId: second.canvasId,
        namespace: second.namespace,
      });
      expect(untouched).toMatchObject({
        creates: 0,
        edits: 0,
        reads: 0,
        infoReads: 0,
        deletes: 0,
        accessCalls: [],
        grantedPrincipals: [],
      });
      await f.client.canvasesAccessDelete({
        canvas_id: f.input.canvasId,
        channel_ids: ["C12345678"],
      });
      await f.client.canvasesDelete({ canvas_id: f.input.canvasId });
      const deleted = await f.caller.getSlackHumanCanvasState(f.target);
      expect(deleted).toMatchObject({ exists: false, deletes: 1, grantedPrincipals: [] });
      expect(deleted.accessCalls).toHaveLength(3);
      expect(deleted.accessCalls.at(-1)).toMatchObject({
        operation: "delete",
        principal: { kind: "channel", id: "C12345678" },
      });
      await expect(f.caller.seedSlackHumanCanvas(f.input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(
        (
          await f.caller.getSlackHumanCanvasState({
            ...f.target,
            canvasId: second.canvasId,
            namespace: second.namespace,
          })
        ).exists,
      ).toBe(true);
      await assertNoHumanCanvasAppRows(db);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

async function seedMirrorInspectionFixture(db: TestDb) {
  const f = await seedSlackReviewFixture(db, { publicChannelId: "CTESTREVIEW" });
  const info = await f.coreFake.conversationsInfo({ channel: "CTESTREVIEW" });
  vi.spyOn(f.coreFake, "conversationsInfo").mockResolvedValue({ ...info, name: "release-notes" });
  const caller = e2eRouter.createCaller(callerContext(db, f.task));
  const choiceInput = {
    taskId: f.task.taskId,
    resultId: f.submitted.resultId,
    attemptId: f.submitted.attemptId,
    authenticatedSurface: { kind: "web" as const, actorUserId: f.task.userId },
  };
  const [selected] = await prepareResultDocumentPublicationChoices(db, "slack", {
    ...choiceInput,
    requestNonce: "fixture-selected-publication",
  });
  const [draft] = await prepareResultDocumentPublicationChoices(db, "slack", {
    ...choiceInput,
    requestNonce: "fixture-unconsumed-draft",
  });
  const documentId = selected?.documents[0]?.documentId;
  if (!selected || !draft || !documentId) throw new Error("real publication choices missing");
  const target = {
    projectId: f.task.projectId,
    taskId: f.task.taskId,
    integrationId: f.slack.binding.id,
    documentId,
  };
  return { f, caller, selected, draft, target };
}

async function acceptMirrorInspectionFixture(
  db: TestDb,
  setup: Awaited<ReturnType<typeof seedMirrorInspectionFixture>>,
) {
  const { f, selected, target } = setup;
  await acceptResultAttempt(db, {
    taskId: f.task.taskId,
    resultId: f.submitted.resultId,
    attemptId: f.submitted.attemptId,
    actor: { kind: "user", id: f.task.userId },
    decision: "accept",
    commandId: "fixture-inspection-accept",
    documentPublication: selected.documentPublication,
  });
  const [association] = await db
    .select()
    .from(slackCanvasPublicationDocuments)
    .where(
      and(
        eq(slackCanvasPublicationDocuments.requestId, selected.documentPublication.requestId),
        eq(slackCanvasPublicationDocuments.documentId, target.documentId),
      ),
    );
  const [document] = await db.select().from(documents).where(eq(documents.id, target.documentId));
  if (!association || !document?.currentRevisionId)
    throw new Error("accepted native document missing");
  const client = createEnvGatedSlackClient(f.slack.integration, f.slack.binding.id);
  const canvas = await client.canvasesCreate({
    title: "Inspector negative proof target",
    document_content: { type: "markdown", markdown: "No confirmed app publication receipt." },
  });
  const entityId = ulid();
  const bindingId = ulid();
  await db.insert(integrationEntities).values({
    id: entityId,
    accountId: f.task.accountId,
    providerScopeId: f.slack.providerScopeId,
    accountIntegrationId: f.slack.integration.id,
    entityKind: "document",
    externalId: canvas.canvasId,
  });
  await db.insert(documentBindings).values({
    id: bindingId,
    accountId: f.task.accountId,
    projectId: f.task.projectId,
    documentId: target.documentId,
    accountIntegrationId: f.slack.integration.id,
    projectIntegrationId: f.slack.binding.id,
    providerScopeId: f.slack.providerScopeId,
    integrationEntityId: entityId,
    origin: "owned",
    state: "live",
    creationProvenance: "fixture_inspector_negative_proof",
    createdByUserId: f.task.userId,
    desiredDocumentRevisionId: document.currentRevisionId,
    appliedDocumentRevisionId: document.currentRevisionId,
  });
  await db.insert(slackCanvasBindingState).values({
    bindingId,
    projectId: f.task.projectId,
    generation: 1,
    mirrorStatus: "active",
    refId: association.destination.id,
    conversionPhase: "editable",
  });
  // A binding and an asserted link identity are deliberately insufficient evidence:
  // this fixture never sends a publication link or confirms an access receipt.
  const linkReceipt = {
    channelId: association.destination.id,
    providerMessageId: "1700000000.099999",
  };
  await db
    .update(slackCanvasPublicationDocuments)
    .set({
      bindingId,
      bindingGeneration: 1,
      appliedRevisionId: document.currentRevisionId,
      linkReceipt,
    })
    .where(eq(slackCanvasPublicationDocuments.id, association.id));
  return {
    ...setup,
    association,
    document,
    bindingId,
    client,
    canvasId: canvas.canvasId,
    linkReceipt,
  };
}

describe("core Canvas inspector evidence safety", () => {
  beforeEach(() => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    setSlackRoutingClientFactory();
  });

  it("seeds a mapped DM failure that its owner can retry through current channel authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seedSlackReviewFixture(db, {});
      const viewer = await scaffoldTask(db, { withWorker: false });
      const [user] = await db
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, viewer.userId));
      if (!user) throw new Error("delivery fixture viewer missing");
      const failures = await seedDeliveryFailures(db, {
        taskId: f.task.taskId,
        projectId: f.task.projectId,
        accountId: f.task.accountId,
        ownerUserId: f.task.userId,
        viewerEmail: user.email,
        slack: { bindingId: f.slack.binding.id, channel: "CTESTREVIEW", threadTs: "1.0" },
      });
      const [privateFailure] = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, failures.privateOpId));
      const [channel] = await db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, privateFailure?.channelId ?? ""));
      expect(channel).toMatchObject({
        kind: "dm",
        privacy: "private",
        ownerUserId: f.task.userId,
        coordinates: {
          installationId: f.slack.integration.id,
          channel: "D0DELIVERYFAILURES",
          thread_ts: "1.0",
          ownerProviderUserId: "UREVIEWER",
        },
      });
      const caller = integrationOutboxRouter.createCaller(callerContext(db, f.task));
      await expect(caller.retry({ opId: failures.privateOpId })).resolves.toMatchObject({
        status: "pending",
      });
      expect(
        (
          await db
            .select()
            .from(integrationOutbox)
            .where(eq(integrationOutbox.id, failures.privateOpId))
        )[0]?.status,
      ).toBe("pending");
      setSlackRoutingClientFactory();
      registerEnvGatedSlackFakeBinding(f.slack.binding.id, f.slack.integration.id);
      await runCoreResultCardPass(db);
      const [sent] = await db
        .select({ status: integrationOutbox.status, error: integrationOutbox.lastErrorCode })
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, failures.privateOpId));
      expect(sent).toEqual({ status: "sent", error: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("completes frozen core publication through the default running-app transport and confirmed link", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { f, selected, target, caller } = await seedMirrorInspectionFixture(db);
      expect(selected.label).toBe("#release-notes");
      expect(selected.confirmationText).toContain("to #release-notes as a live Canvas.");
      setSlackRoutingClientFactory();
      await acceptResultAttempt(db, {
        taskId: f.task.taskId,
        resultId: f.submitted.resultId,
        attemptId: f.submitted.attemptId,
        actor: { kind: "user", id: f.task.userId },
        decision: "accept",
        commandId: "default-transport-publish",
        documentPublication: selected.documentPublication,
      });
      const { runCanvasMirrorLanes } = await import("../helpers/canvas-due-work");
      for (let pass = 0; pass < 12; pass++) {
        await runCanvasMirrorLanes(db, { now: () => new Date(Date.now() + 120000) });
        await runCoreResultCardPass(db);
      }
      const evidence = await caller.getCanvasMirrorState(target);
      expect(evidence.publication).toMatchObject({
        status: "published",
        selectedAccessConfirmed: true,
        linkReceiptOutboxConfirmed: true,
      });
      expect(evidence.fakeSlack.linkPostCount).toBe(1);
      expect(evidence.fakeSlack.canvasCreateCount).toBe(1);
      await runCanvasMirrorLanes(db, { now: () => new Date(Date.now() + 120000) });
      await runCoreResultCardPass(db);
      const replay = await caller.getCanvasMirrorState(target);
      expect(replay.fakeSlack.canvasCreateCount).toBe(1);
      expect(replay.fakeSlack.linkPostCount).toBe(1);
      expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
      const { loadResultPublishedCanvasUrls } =
        await import("@/server/engine/results/publish-status");
      const urls = await loadResultPublishedCanvasUrls(db, f.submitted.attemptId);
      expect(urls.get(target.documentId)).toMatch(/^https:\/\/app\.slack\.com\/docs\//);
      await db
        .update(taskChannels)
        .set({ status: "closed" })
        .where(eq(taskChannels.id, f.card.channelId));
      expect(await loadResultPublishedCanvasUrls(db, f.submitted.attemptId)).toEqual(new Map());
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("selects only a committed review's exact request, never the newest unconsumed draft", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const setup = await seedMirrorInspectionFixture(db);
      const { caller, selected, draft, target } = setup;
      await expect(caller.getCanvasMirrorState(target)).resolves.toMatchObject({
        publication: null,
      });
      const explicitDraft = await caller.getCanvasMirrorState({
        ...target,
        requestId: draft.documentPublication.requestId,
      });
      expect(explicitDraft.publication).toMatchObject({
        consumed: false,
        status: null,
        selectedAccessConfirmed: false,
        linkReceiptOutboxConfirmed: false,
        confirmedPublicationProof: null,
      });
      await acceptMirrorInspectionFixture(db, setup);
      await db
        .update(slackCanvasPublishRequests)
        .set({ createdAt: new Date("2099-01-01T00:00:00Z") })
        .where(eq(slackCanvasPublishRequests.id, draft.documentPublication.requestId));
      const accepted = await caller.getCanvasMirrorState(target);
      expect(accepted.publication).toMatchObject({
        requestId: selected.documentPublication.requestId,
        consumed: true,
        bindingMatches: true,
        selectedAccessConfirmed: false,
        linkReceiptOutboxConfirmed: false,
        confirmedPublicationProof: null,
      });
      expect(accepted.publication?.status).not.toBe("published");
      const newerDraft = await caller.getCanvasMirrorState({
        ...target,
        requestId: draft.documentPublication.requestId,
      });
      expect(newerDraft.publication).toMatchObject({
        requestId: draft.documentPublication.requestId,
        consumed: false,
        status: null,
        confirmedPublicationProof: null,
      });
      expect(newerDraft.fakeSlack.linkPostCount).toBe(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not promote a link receipt, fake grant or pending/unknown outbox row to published proof", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const setup = await acceptMirrorInspectionFixture(db, await seedMirrorInspectionFixture(db));
      const { f, association, caller, target, canvasId, client, linkReceipt } = setup;
      const channelId = association.destination.coordinates.channel;
      if (typeof channelId !== "string") throw new Error("publication channel missing");
      await client.canvasesAccessSet({
        canvas_id: canvasId,
        channel_ids: [channelId],
        access_level: "write",
      });
      await client.canvasesAccessSet({
        canvas_id: canvasId,
        channel_ids: ["C_HIDDEN_INSPECTOR"],
        access_level: "read",
      });
      await client.canvasesAccessSet({
        canvas_id: canvasId,
        user_ids: ["U_HIDDEN_INSPECTOR"],
        access_level: "read",
      });
      const noReceipt = await caller.getCanvasMirrorState(target);
      expect(noReceipt.publication).toMatchObject({
        bindingMatches: true,
        linkReceiptPresent: true,
        selectedAccessConfirmed: false,
        linkReceiptOutboxConfirmed: false,
        confirmedPublicationProof: null,
      });
      expect(noReceipt.noticeOutbox).toEqual([]);
      expect(noReceipt.fakeSlack).toMatchObject({ canvasGrantCount: 1, linkPostCount: 0 });
      expect(noReceipt.fakeSlack.accessCalls).toHaveLength(1);
      for (const secret of [
        "C_HIDDEN_INSPECTOR",
        "U_HIDDEN_INSPECTOR",
        f.slack.integration.botToken,
        f.slack.integration.signingSecret,
      ])
        expect(JSON.stringify(noReceipt)).not.toContain(secret);
      const [op] = await db
        .insert(integrationOutbox)
        .values({
          accountId: f.task.accountId,
          projectId: f.task.projectId,
          taskId: f.task.taskId,
          channelId: association.destination.id,
          subjectKind: "task_channel",
          op: "post",
          destination: {
            provider: association.destination.provider,
            kind: association.destination.kind,
            connection: {
              accountId: f.task.accountId,
              provider: "slack",
              connectionKey: f.slack.integration.id,
            },
            coordinates: association.destination.coordinates,
            logicalKey: association.destination.logicalKey,
          },
          payload: { op: "post", text: "Incomplete fixture transport" },
          actor: { kind: "system" },
          idempotencyKey: "fixture-inspection-incomplete-link",
          status: "pending",
          providerMessageId: linkReceipt.providerMessageId,
        })
        .returning();
      if (!op) throw new Error("pending outbox fixture missing");
      for (const status of ["pending", "unconfirmed"] as const) {
        await db.update(integrationOutbox).set({ status }).where(eq(integrationOutbox.id, op.id));
        const state = await caller.getCanvasMirrorState(target);
        expect(state.publication).toMatchObject({
          linkReceiptOutboxConfirmed: false,
          selectedAccessConfirmed: false,
          confirmedPublicationProof: null,
        });
        expect(state.publication?.status).not.toBe("published");
        expect(state.noticeOutbox).toEqual([
          { id: op.id, status, sentAt: null, providerMessageIdPresent: true, confirmed: false },
        ]);
        expect(state.fakeSlack.linkPostCount).toBe(0);
      }
      await db
        .update(slackCanvasPublicationDocuments)
        .set({
          linkReceipt: {
            ...linkReceipt,
            providerMessageId: "other-provider-message",
          },
        })
        .where(eq(slackCanvasPublicationDocuments.id, association.id));
      expect((await caller.getCanvasMirrorState(target)).noticeOutbox).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "reads core channel authority without mutating it (extra channel=%s)",
    async (extraChannel) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { f, caller, target } = await seedMirrorInspectionFixture(db);
        if (extraChannel) {
          await seedSlackTaskChannel(db, f.task, { channel: "C_EXTRA", ts: "1700000000.001000" });
        }
        const readAuthority = async () => ({
          tasks: await db
            .select({ source: tasks.source })
            .from(tasks)
            .where(eq(tasks.id, f.task.taskId)),
          refs: await db.select().from(taskChannels).where(eq(taskChannels.taskId, f.task.taskId)),
        });
        const before = await readAuthority();
        const state = await caller.getCanvasMirrorState(target);
        expect(state.coreOnly).toEqual({
          taskSource: before.tasks[0]?.source,
          coreChannelCount: before.refs.length,
        });
        expect(await readAuthority()).toEqual(before);
        expect(state.publication).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses mismatched task/project/document/install/request actors and hidden destination relationships", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { f, caller, target, selected, draft } = await seedMirrorInspectionFixture(db);
      const selectedId = selected.documentPublication.requestId;
      const explicit = { ...target, requestId: selectedId };
      const other = await scaffoldTask(db, {
        accountId: f.task.accountId,
        userId: f.task.userId,
        withWorker: false,
      });
      const otherSlack = await seedSlackIntegration(db, other, {
        integration: { externalWorkspaceId: "T_FOREIGN_INSPECTOR" },
      });
      const detached = await createDocumentAsHuman(
        db,
        { projectId: f.task.projectId, userId: f.task.userId },
        {
          placement: "library",
          title: "Unrelated private lineage",
          kind: GENERAL_DOCUMENT_KIND_NAME,
          body: "Not attached to this task",
          rationale: "Scope refusal fixture",
        },
      );
      for (const patch of [
        { taskId: other.taskId },
        { projectId: other.projectId },
        { documentId: detached.id },
        { integrationId: otherSlack.binding.id },
        { requestId: "00000000-0000-4000-8000-000000000000" },
      ]) {
        const refused = caller.getCanvasMirrorState({ ...explicit, ...patch });
        await expect(refused).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(refused).rejects.not.toThrow(f.slack.integration.id);
        await expect(refused).rejects.not.toThrow(detached.title);
      }
      await expect(
        caller.getCanvasMirrorState({ ...target, documentId: detached.id }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      const [request] = await db
        .select()
        .from(slackCanvasPublishRequests)
        .where(eq(slackCanvasPublishRequests.id, selectedId));
      if (!request) throw new Error("selection missing");
      await db
        .update(slackCanvasPublishRequests)
        .set({ actorUserId: "not-session-actor" })
        .where(eq(slackCanvasPublishRequests.id, selectedId));
      await expect(caller.getCanvasMirrorState(explicit)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await db
        .update(slackCanvasPublishRequests)
        .set({ actorUserId: request.actorUserId })
        .where(eq(slackCanvasPublishRequests.id, selectedId));
      for (const installation of [
        { ...request.snapshot.installation, externalWorkspaceId: "T_WRONG" },
        { ...request.snapshot.installation, accountIntegrationId: otherSlack.integration.id },
        { ...request.snapshot.installation, projectIntegrationId: otherSlack.binding.id },
      ]) {
        await db
          .update(slackCanvasPublishRequests)
          .set({ snapshot: { ...request.snapshot, installation } })
          .where(eq(slackCanvasPublishRequests.id, selectedId));
        await expect(caller.getCanvasMirrorState(explicit)).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      }
      await db
        .update(slackCanvasPublishRequests)
        .set({ snapshot: request.snapshot })
        .where(eq(slackCanvasPublishRequests.id, selectedId));
      const [association] = await db
        .select()
        .from(slackCanvasPublicationDocuments)
        .where(eq(slackCanvasPublicationDocuments.requestId, selectedId));
      if (!association) throw new Error("association missing");
      await db
        .update(slackCanvasPublicationDocuments)
        .set({
          installation: {
            ...association.installation,
            accountIntegrationId: otherSlack.integration.id,
          },
        })
        .where(eq(slackCanvasPublicationDocuments.id, association.id));
      await expect(caller.getCanvasMirrorState(explicit)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      await db
        .update(slackCanvasPublicationDocuments)
        .set({ installation: association.installation })
        .where(eq(slackCanvasPublicationDocuments.id, association.id));
      const hiddenOwner = await scaffoldTask(db, { withWorker: false });
      await db
        .update(taskChannels)
        .set({ privacy: "private", ownerUserId: hiddenOwner.userId })
        .where(eq(taskChannels.id, request.selectedDestinationTaskChannelId));
      await expect(
        caller.getCanvasMirrorState({ ...target, requestId: draft.documentPublication.requestId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("loopback GitLab human prerequisite fixture", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("binds human OAuth to only the administrator's exact loopback project host", async () => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_FORGE_FAKE", "1");
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldTask(db, {
        taskNumber: 948,
        taskSlug: "loopback-forge-human",
        repository: false,
      });
      const caller = e2eRouter.createCaller(callerContext(db, f));
      const input = {
        projectId: f.projectId,
        provider: "gitlab" as const,
        providerUserId: "42",
        login: "reviewer",
        email: "reviewer@unc.invalid",
        handle: "reviewer",
        loopbackGitlabInstance: true as const,
      };
      await expect(caller.seedForgeWriter(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
      for (const [index, repoUrl] of [
        "https://gitlab.com/fixture/repository",
        "https://127.0.0.1:12345/foreign/repository",
        "https://github.com/fixture/repository",
      ].entries()) {
        const remote = await attachFixtureRepository(db, f, {
          repoUrl,
          forgeRepoId: String(index + 1),
        });
        await expect(caller.seedForgeWriter(input)).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await db.transaction(async (tx) => {
          await retireProjectRemote(tx, remote, "retiring");
          await retireProjectRemote(tx, remote, "retired");
        });
      }
      await attachFixtureRepository(db, f, {
        repoUrl: "https://127.0.0.1:12345/fixture/repository",
        forgeRepoId: "7",
      });
      for (const [key, value] of [
        ["E2E_DB", "vitest"],
        ["UNC_FORGE_FAKE", "0"],
      ] as const) {
        vi.stubEnv(key, value);
        await expect(caller.seedForgeWriter(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
        vi.stubEnv(key, key === "E2E_DB" ? "postgres" : "1");
      }
      await db.update(members).set({ role: "member" }).where(eq(members.userId, f.userId));
      await expect(caller.seedForgeWriter(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
      await db.update(members).set({ role: "owner" }).where(eq(members.userId, f.userId));
      expect(await db.select().from(accountIntegrations)).toHaveLength(0);
      const { userId } = await caller.seedForgeWriter(input);
      const [instance] = await db.select().from(accountIntegrations);
      if (!instance) throw new Error("GitLab instance prerequisite missing");
      expect(instance).toMatchObject({
        accountId: f.accountId,
        provider: "gitlab_instance",
        externalId: "127.0.0.1:12345",
      });
      const [link] = await db
        .select()
        .from(credentialAccounts)
        .where(
          and(
            eq(credentialAccounts.userId, userId),
            eq(credentialAccounts.providerId, `gitlab:${instance.id}`),
          ),
        );
      expect(link).toMatchObject({
        providerId: `gitlab:${instance.id}`,
        gitlabInstanceId: instance.id,
        accountId: "42",
        forgeLogin: "reviewer",
      });
      expect(await db.select().from(integrationOutbox)).toHaveLength(0);
      expect(await db.select().from(resultAttempts)).toHaveLength(0);
      expect(await db.select().from(taskChannels)).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("ordinary human file fixture safety", () => {
  beforeEach(() => {
    vi.stubEnv("E2E_DB", "pglite");
    vi.stubEnv("UNC_SLACK_FAKE", "1");
  });
  afterEach(() => vi.unstubAllEnvs());
  async function fixture(db: TestDb) {
    const f = await seedHumanCanvasFixture(db);
    const input = {
      projectId: f.scaffold.projectId,
      integrationId: f.slack.binding.id,
      ownerProviderUserId: HUMAN_USER,
      namespace: "inb13-file",
      fileId: "F98765432",
      filename: "evidence.txt",
      text: "Complete signed human file evidence: café.",
      hold: true,
    };
    const { projectId, integrationId, ownerProviderUserId, namespace, fileId } = input;
    return {
      ...f,
      input,
      fileTarget: { projectId, integrationId, ownerProviderUserId, namespace, fileId },
    };
  }
  it("holds bounded provider bytes without writing any application outcome and releases only the exact fixture", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      const metadata = await f.caller.seedSlackHumanFile(f.input);
      const url = metadata.url_private_download;
      if (typeof url !== "string" || !f.client.downloadPrivateFile)
        throw new Error("Normal file provider fixture missing");
      expect(await f.client.filesInfo({ file: f.input.fileId })).toEqual(metadata);
      let settled = false;
      const downloaded = f.client
        .downloadPrivateFile({
          url,
          maxBytes: 65536,
          declaredSize: Buffer.byteLength(f.input.text),
        })
        .then((value) => {
          settled = true;
          return value;
        });
      await vi.waitFor(async () => {
        expect(await f.caller.slackHumanFileState(f.fileTarget)).toMatchObject({
          infoReads: 1,
          downloads: 1,
          waiting: 1,
          held: true,
        });
      });
      expect(settled).toBe(false);
      expect(await db.select().from(uploads)).toEqual([]);
      expect(await db.select().from(integrationDeliveryAttachments)).toEqual([]);
      expect(
        await f.caller.getSlackFilePreparation({
          projectId: f.input.projectId,
          integrationId: f.input.integrationId,
          ownerProviderUserId: HUMAN_USER,
          channel: "C12345678",
          messageTs: "1700000000.000100",
        }),
      ).toEqual({ deliveries: [], attachments: [] });
      for (const patch of [
        { namespace: "other" },
        { fileId: "F11111111" },
        { integrationId: "missing" },
        { ownerProviderUserId: "U11111111" },
      ])
        await expect(
          f.caller.slackHumanFileState({ ...f.fileTarget, ...patch, release: true }),
        ).rejects.toThrow();
      expect(settled).toBe(false);
      const state = await f.caller.slackHumanFileState({ ...f.fileTarget, release: true });
      expect(JSON.stringify(state)).not.toMatch(/café|files-pri|evidence.txt/);
      expect(Buffer.from((await downloaded).bytes).toString()).toBe(f.input.text);
      await expect(
        f.client.downloadPrivateFile({ url: "https://evil.example/private", maxBytes: 65536 }),
      ).rejects.toThrow();
      await expect(f.client.downloadPrivateFile({ url, maxBytes: 1 })).rejects.toThrow();
      expect((await f.caller.slackHumanFileState(f.fileTarget)).downloads).toBe(1);
      await expect(f.caller.seedSlackHumanFile(f.input)).rejects.toMatchObject({
        code: "CONFLICT",
      });
      expect(await db.select().from(uploads)).toEqual([]);
      expect(await db.select().from(integrationDeliveryAttachments)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it.each([
    ["E2E_DB", "vitest"],
    ["UNC_SLACK_FAKE", "0"],
  ] as const)("requires %s for seed, release and checkpoint reads", async (gate, value) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await fixture(db);
      await f.caller.seedSlackHumanFile(f.input);
      vi.stubEnv(gate, value);
      await expect(f.caller.seedSlackHumanFile(f.input)).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        f.caller.slackHumanFileState({ ...f.fileTarget, release: true }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        f.caller.getSlackFilePreparation({
          projectId: f.input.projectId,
          integrationId: f.input.integrationId,
          ownerProviderUserId: HUMAN_USER,
          channel: "C12345678",
          messageTs: "1700000000.000100",
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
