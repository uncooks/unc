import { requestCanvasSync } from "@/server/integrations/slack/canvas-sync-requests";
import { useFakeContentionClock } from "../helpers/contention-clock";
import { nowaitProbe, deadlockCount } from "../helpers/postgres-lock-probes";
import {
  lockResultInputRows,
  prelockResultSubmissionProviderAuthority,
} from "@/server/engine/results/items";
import { bumpCredentialEpoch, clearExternalFailureCauses } from "@/server/external-failure/cause";
import {
  slackExternalCall,
  withSlackExternalClient,
  SlackExternalAdmissionSuperseded,
} from "@/server/integrations/slack/external-work";
import {
  beginCanvasProviderDispatch,
  canvasProviderAttempt,
} from "@/server/integrations/slack/canvas-dispatch";
import { externalFailureCauses, externalFailureBlockedWork } from "@/server/db/schema";
import {
  markAccountHardDeletionStarted,
  startProjectHardDeletion,
} from "@/server/engine/hard-delete";
import { must } from "../helpers/assert";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { dispatchFakeSlackAttempt } from "../helpers/fake-slack";
import { seedSlackTaskChannel } from "../helpers/slack-core";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import {
  runCanvasMirrorLanes,
  runCanvasPullLane,
  runCanvasSyncDrainLane,
} from "../helpers/canvas-due-work";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { and, count, eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { splitMarkdownBlocks } from "@/lib/markdown-merge";
import { formatDocumentRef, formatDocumentRevisionRef } from "@/lib/unc-ref";
import type { AppDb } from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import { requireLiveDocumentRow } from "@/server/db/live-document";
import {
  accountIntegrationProjects,
  accountIntegrations,
  agents,
  canvasSyncRequests,
  documentBindings,
  documentBindingWork,
  documentObservations,
  documentRevisions,
  documents,
  events,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  integrationEntities,
  members,
  projectIntegrations,
  projects,
  resultInputInvalidationIntents,
  slackCanvasBindingState,
  slackInstallationSecrets,
  tasks,
  taskStates,
  taskChannels,
  users,
} from "@/server/db/schema";
import {
  createDocumentAsHuman,
  mcpCreateDocument,
  resolveMcpDocumentRead,
  mcpUpdateProviderDocument,
  promoteDocumentAsHuman,
  providerActorFromSession,
} from "@/server/engine/documents";
import {
  grantDocumentAttachmentAsHuman,
  revokeDocumentAttachmentAsHuman,
} from "@/server/engine/document-attachments";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { drainResultInputInvalidationIntents } from "@/server/engine/results/input-invalidation-intents";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { documentProposalMutationCommand } from "@/server/engine/document-proposals";
import { requestCanvasSyncForAccountIntegration } from "@/server/integrations/slack/canvas-sync-requests";
import {
  claimCanvasBindingWork,
  runClaimedCanvasBindingWork,
} from "@/server/integrations/slack/canvas-mirror";
import { readCanvasMirror } from "@/server/integrations/slack/canvas-binding-state";
import {
  CanvasPullBusyError,
  EDITABLE_CANVAS_PULL_BATCH_SIZE,
  editableCanvasPullCandidatesQuery,
  pullEditableSlackCanvas,
} from "@/server/integrations/slack/canvas-round-trip-service";
import { armSlackHumanDocumentMentions } from "@/server/integrations/slack/canvas-ingress";
import { isCanvasAccessCleanupPending } from "@/server/integrations/slack/canvas-content-barrier";
import { readAccessOps } from "@/server/integrations/provider-sync-storage";
import {
  mutateEditableSlackCanvas,
  reconcileEditableSlackCanvasReceipt,
} from "@/server/integrations/slack/canvas-mutation-service";
import { slackCanvasMutationChange } from "@/server/integrations/slack/canvas-provider-adapter";
import {
  applyEnvGatedSlackFakeCanvasHumanEdit,
  createEnvGatedSlackClient,
  inspectEnvGatedSlackFake,
  resetEnvGatedSlackFake,
  setEnvGatedSlackFakeHooks,
  SlackApiError,
} from "@/server/integrations/slack/client";
import { lockProviderBindingContext } from "@/server/integrations/access";
import {
  bindProviderDocument,
  upsertProviderEntity,
} from "@/server/integrations/provider-entities";
import {
  providerRegistry,
  type ProviderBindingIdentity,
  type ProviderDocumentResult,
  type ProviderEntityIdentity,
} from "@/server/integrations/provider-registry";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { documentRouter } from "@/server/trpc/routers/document";
import { memberRouter } from "@/server/trpc/routers/member";
import { accountRouter } from "@/server/trpc/routers/account";
import { buildMcpSession, scaffoldTask, scaffoldTaskView } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { createFakeSlackClient } from "../helpers/fake-slack";
import {
  assertSessionConnectionFree,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import {
  bindTaskToSlackConversation,
  seedExternalIdentity,
  seedSlackIntegration,
} from "../helpers/slack";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { insertDocumentFixtures } from "../helpers/document-fixtures";
import { seedCanvasSystemOp } from "../helpers/provider";

describePostgres("editable Slack Canvas round-trip races", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;
  let third: PostgresSession;
  let fourth: PostgresSession;
  const originalFake = process.env.UNC_SLACK_FAKE;
  const originalOrigin = process.env.UNC_PUBLIC_URL;

  beforeEach(async () => {
    process.env.UNC_SLACK_FAKE = "1";
    process.env.UNC_PUBLIC_URL = "https://canvas-race.example.test";
    env = await createPostgresTestEnv({
      label: "slack_canvas_round_trip",
      schema: { kind: "app" },
    });
    first = await env.session("Canvas pull one");
    second = await env.session("Canvas pull two");
    third = await env.session("Canvas mutation three");
    fourth = await env.session("Canvas mutation competitor");
    setTestDb(first.db);
  }, 180_000);

  afterEach(async () => {
    setTestDb(null);
    vi.restoreAllMocks();
    await env.destroy();
    if (originalFake === undefined) delete process.env.UNC_SLACK_FAKE;
    else process.env.UNC_SLACK_FAKE = originalFake;
    if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
    else process.env.UNC_PUBLIC_URL = originalOrigin;
  });

  /**
   * An editable Canvas document. By default the scaffold task owns it and is
   * bound to a Slack conversation. `attached` makes it a Library document the
   * task holds through an edit attachment instead, on a task with no
   * conversation, no worker and an optional itemless Result, so a submission
   * accepts atomically in its own transaction.
   */
  async function seedEditableCanvas(
    options: { suffix?: string; taskNumber?: number; attached?: boolean } = {},
  ) {
    const suffix = options.suffix ? `_${options.suffix}` : "";
    const scaffold = await scaffoldTask(first.db, {
      withoutCheckout: true,
      taskNumber: options.taskNumber ?? 9651,
      taskSlug: `canvas-race${suffix.replaceAll("_", "-")}`,
      ...(options.attached ? { withWorker: false } : {}),
    });
    const integration = await seedSlackIntegration(first.db, scaffold);
    const title = "Editable race spec";
    const body = "## Goal\n\nShip safely.\n\n## Safety\n\nKeep the human edit.";
    let created: { id: string; body: string; revision: { id: string } };
    if (options.attached) {
      await updateTaskPolicy(first.db, scaffold.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "optional",
        validationEffort: "off",
      });
      const human = { projectId: scaffold.projectId, userId: scaffold.userId };
      created = await createDocumentAsHuman(first.db, human, {
        placement: "library",
        title,
        kind: "canvas",
        body,
        rationale: "Create the attached Canvas race fixture.",
      });
      await grantDocumentAttachmentAsHuman(first.db, human, {
        taskId: scaffold.taskId,
        documentId: created.id,
        revisionId: created.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
    } else {
      await bindTaskToSlackConversation(first.db, scaffold, integration.binding);
      await seedSlackTaskChannel(first.db, scaffold, {
        channel: `CCANVAS${String(options.taskNumber ?? 9651)}`,
        ts: "1700000000.000001",
      });
      created = await mcpCreateDocument(
        first.db,
        buildMcpSession(scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
        {
          title,
          body,
          rationale: "Create the editable Canvas race fixture.",
          kind: "canvas",
        },
      );
    }
    // One Slack block per Markdown block, ids the way a canvas download carries
    // them: the observation's `blocks[]` is the only place block identity lives.
    const blocks = splitMarkdownBlocks(created.body).map((markdown, index) => ({
      id: `S${suffix}_${String(index + 1)}`,
      tag: markdown.startsWith("#") ? "h2" : "p",
      markdown,
    }));
    const observationId = `document_observation_canvas_race${suffix}`;
    await first.db.transaction(async (tx) => {
      await lockAccountNotDeleting(tx, scaffold.accountId);
      const context = await lockProviderBindingContext(tx, {
        accountIntegrationId: integration.integration.id,
        bindingId: integration.binding.id,
        projectId: scaffold.projectId,
        provider: "slack",
        lifecycleRevision: integration.integration.lifecycleRevision,
        accessRevision: integration.integration.accessRevision,
        bindingRevision: integration.binding.bindingRevision,
        actorUserId: scaffold.userId,
      });
      if (!context) throw new Error("provider context fixture missing");
      const entity = await upsertProviderEntity(tx, context, {
        entityKind: "document",
        externalId: `F_CANVAS_RACE${suffix.toUpperCase()}`,
        cachedDisplayName: "Editable race spec",
      });
      const binding = await bindProviderDocument(tx, context, {
        bindingId: `document_binding_canvas_race${suffix}`,
        documentId: created.id,
        entityId: entity.id,
        creationProvenance: "canvas_mirror_conversion",
        createdByUserId: scaffold.userId,
      });
      await tx.insert(documentObservations).values({
        id: observationId,
        projectId: scaffold.projectId,
        number: 10001,
        bindingId: binding.id,
        documentId: created.id,
        documentRevisionId: created.revision.id,
        providerRevisionToken: "exact-fixture",
        providerContentHash: "semantic-fixture",
        providerMetadata: {
          exactFingerprint: "exact-fixture",
          semanticFingerprint: "semantic-fixture",
          blocks,
          losses: [],
          unresolvedContainers: false,
        },
        cause: "canvas_mirror_conversion",
        observedAt: new Date(),
        verifiedCurrentAt: new Date(),
        availability: "available",
      });
      await tx
        .update(documentBindings)
        .set({ currentObservationId: observationId })
        .where(eq(documentBindings.id, binding.id));
    });
    const [row] = await first.db
      .select({
        document: documents,
        binding: documentBindings,
        entity: integrationEntities,
        observation: documentObservations,
      })
      .from(documents)
      .innerJoin(documentBindings, eq(documentBindings.documentId, documents.id))
      .innerJoin(
        integrationEntities,
        eq(integrationEntities.id, documentBindings.integrationEntityId),
      )
      .innerJoin(
        documentObservations,
        eq(documentObservations.id, documentBindings.currentObservationId),
      )
      .where(eq(documents.id, created.id))
      .limit(1);
    if (!row) throw new Error("editable Canvas fixture did not convert");
    return { scaffold, integration, ...row, document: requireLiveDocumentRow(row.document) };
  }

  async function seedPublicEditableCanvas(options: { suffix: string; taskNumber: number }) {
    const seeded = await seedEditableCanvas(options);
    const fakeStateId = seeded.integration.binding.id;
    resetEnvGatedSlackFake(fakeStateId);
    const fake = createEnvGatedSlackClient(seeded.integration.integration, fakeStateId);
    const canvas = await fake.canvasesCreate({
      title: seeded.document.title,
      document_content: { type: "markdown", markdown: seeded.document.body },
    });
    await first.db
      .update(integrationEntities)
      .set({ externalId: canvas.canvasId })
      .where(eq(integrationEntities.id, seeded.entity.id));
    const pulled = await pullEditableSlackCanvas(first.db, {
      projectId: seeded.scaffold.projectId,
      documentId: seeded.document.id,
      force: true,
      actor: { kind: "system" },
    });
    if (pulled.kind === "busy" || pulled.kind === "not_provider_backed") {
      throw new Error("public provider fixture did not create an observation");
    }
    const [fresh] = await first.db
      .select({
        document: documents,
        binding: documentBindings,
        observation: documentObservations,
      })
      .from(documents)
      .innerJoin(documentBindings, eq(documentBindings.documentId, documents.id))
      .innerJoin(
        documentObservations,
        eq(documentObservations.id, documentBindings.currentObservationId),
      )
      .where(eq(documents.id, seeded.document.id))
      .limit(1);
    if (!fresh) throw new Error("public provider fixture refresh missing");
    return {
      ...seeded,
      ...fresh,
      document: requireLiveDocumentRow(fresh.document),
      fakeStateId,
      canvasId: canvas.canvasId,
    };
  }

  it("locks Result provider authority before bindings without a confirmation deadlock", async () => {
    const row = await seedEditableCanvas();
    await second.query("BEGIN");
    await second.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
      row.integration.integration.id,
    ]);
    const confirmer = third.db.transaction(async (tx) => {
      await lockResultInputRows(tx, {
        bindingIds: [row.binding.id],
        documentModes: new Map([[row.document.id, "update"]]),
      });
      // The confirmation join reacquires authority and binding at UPDATE mode.
      await tx
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, row.integration.integration.id))
        .for("update");
      await tx
        .select({ id: documentBindings.id })
        .from(documentBindings)
        .where(eq(documentBindings.id, row.binding.id))
        .for("update");
    });
    const settled = Promise.allSettled([confirmer]);
    try {
      await env.waitUntilBlocked(third, { operation: confirmer });
      // Authority-first provider work must finish while confirmation is waiting.
      // Binding-first Result locking closes a real cycle at this statement.
      await second.query("SELECT id FROM document_bindings WHERE id = $1 FOR UPDATE", [
        row.binding.id,
      ]);
      await second.query("COMMIT");
      await expect(confirmer).resolves.toBeUndefined();
    } finally {
      await second.query("ROLLBACK");
      await settled;
    }
  });

  it("takes submission provider authority before task ownership", async () => {
    const row = await seedEditableCanvas();
    await second.query("BEGIN");
    await second.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
      row.integration.integration.id,
    ]);
    const submission = third.db.transaction(async (tx) => {
      await prelockResultSubmissionProviderAuthority(tx, {
        projectId: row.scaffold.projectId,
        taskId: row.scaffold.taskId,
        refs: [
          formatDocumentRevisionRef(
            row.scaffold.projectSlug,
            row.document.seq,
            row.document.version,
          ),
        ],
      });
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, row.scaffold.taskId))
        .for("no key update");
      await lockResultInputRows(tx, {
        bindingIds: [row.binding.id],
        documentModes: new Map([[row.document.id, "update"]]),
      });
    });
    const settled = Promise.allSettled([submission]);
    try {
      await env.waitUntilBlocked(third, { operation: submission });
      await second.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [
        row.scaffold.taskId,
      ]);
      await second.query("COMMIT");
      await expect(submission).resolves.toBeUndefined();
    } finally {
      await second.query("ROLLBACK");
      await settled;
    }
  });

  it("waits for foreground Canvas authority instead of reporting lock contention as unavailable", async () => {
    const row = await seedEditableCanvas();
    await second.query("BEGIN");
    await second.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
      row.integration.integration.id,
    ]);
    const pull = pullEditableSlackCanvas(
      third.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        actor: { kind: "user", userId: row.scaffold.userId },
        force: true,
      },
      { readDocument: (input) => Promise.resolve(mutableRemote(row).read(input)) },
    );
    const settled = Promise.allSettled([pull]);
    try {
      await env.waitUntilBlocked(third, { operation: pull });
      await second.query("COMMIT");
      await expect(pull).resolves.toMatchObject({ kind: "unchanged" });
    } finally {
      await second.query("ROLLBACK");
      await settled;
    }
  });

  it("reports a live pull lease as busy, never as missing backing", async () => {
    const row = await seedEditableCanvas();
    await first.db
      .update(documentBindings)
      .set({
        pullLeaseToken: "foreign-pull-lease",
        pullLeaseExpiresAt: sql`CURRENT_TIMESTAMP + interval '300 seconds'`,
      })
      .where(eq(documentBindings.id, row.binding.id));
    await expect(
      pullEditableSlackCanvas(
        third.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          actor: { kind: "user", userId: row.scaffold.userId },
          force: true,
        },
        { readDocument: (input) => Promise.resolve(mutableRemote(row).read(input)) },
      ),
    ).resolves.toEqual({ kind: "busy" });
  });

  it("reports a claim that lost the observation race after selection as busy", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const pullInput = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      actor: { kind: "user" as const, userId: row.scaffold.userId },
      force: true,
    };
    const deps = {
      readDocument: (input: Parameters<typeof remote.read>[0]) =>
        Promise.resolve(remote.read(input)),
    };
    await second.query("BEGIN");
    await second.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
      row.integration.integration.id,
    ]);
    // The pull has selected its live binding and now waits for provider authority.
    const pull = pullEditableSlackCanvas(third.db, pullInput, deps);
    const settled = Promise.allSettled([pull]);
    try {
      await env.waitUntilBlocked(third, { operation: pull });
      // A peer pull completes meanwhile and moves the binding's observation.
      const peerObservationId = "document_observation_canvas_race_peer";
      await fourth.db.insert(documentObservations).values({
        ...row.observation,
        id: peerObservationId,
        number: row.observation.number + 1,
        observedAt: new Date(),
        verifiedCurrentAt: new Date(),
      });
      await fourth.db
        .update(documentBindings)
        .set({ currentObservationId: peerObservationId })
        .where(eq(documentBindings.id, row.binding.id));
      await second.query("COMMIT");
      await expect(pull).resolves.toEqual({ kind: "busy" });
    } finally {
      await second.query("ROLLBACK");
      await settled;
    }
    const retried = await pullEditableSlackCanvas(third.db, pullInput, deps);
    expect(["unchanged", "identity_changed", "content_changed"]).toContain(retried.kind);
  });

  it("a required pull outlasts a concurrent pull that holds the lease past one second", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const reading = barrier();
    const releaseRead = barrier();
    const holder = pullEditableSlackCanvas(
      second.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        actor: { kind: "user", userId: row.scaffold.userId },
        force: true,
      },
      {
        readDocument: async (input) => {
          reading.release();
          await releaseRead.wait;
          return remote.read(input);
        },
      },
    );
    const settledHolder = Promise.allSettled([holder]);
    try {
      await reading.wait;
      const mutation = mutateEditableSlackCanvas(
        third.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          baseRevisionId: row.document.currentRevisionId,
          baseObservationId: row.observation.id,
          commandId: "canvas-required-pull-outlasts-lease",
          proposed: { title: "Waited for the lease", body: row.document.body },
          actor: { kind: "user", userId: row.scaffold.userId },
        },
        { readDocument: remote.read, mutateDocument: remote.mutate },
      );
      const settledMutation = Promise.allSettled([mutation]);
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      releaseRead.release();
      await expect(holder).resolves.toMatchObject({ kind: "unchanged" });
      await expect(mutation).resolves.toMatchObject({ kind: "saved", appliedSteps: 1 });
      await settledMutation;
    } finally {
      releaseRead.release();
      await settledHolder;
    }
    expect(remote.mutationCount).toBe(1);
  });

  it("registered runtime Canvas read releases task ownership before waiting for provider authority", async () => {
    const row = await seedPublicEditableCanvas({ suffix: "registered_read", taskNumber: 9759 });
    const { runtimeId } = await createTestRuntime(first.db, {
      accountId: row.scaffold.accountId,
    });
    await first.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, row.scaffold.coordinator.id));
    const token = await signMcpJwt(
      {
        sub: row.scaffold.coordinator.wireName,
        task: formatTaskSessionClaimForTest(row.scaffold.taskNumber),
        projectId: row.scaffold.projectId,
        role: "coordinator",
        executionGeneration: 0,
      },
      getMcpJwtSecret(),
    );
    setTestDb(third.db);
    const before = await deadlockCount(env, [third, second]);
    await second.query("BEGIN");
    await second.query("SELECT id FROM account_integrations WHERE id=$1 FOR UPDATE", [
      row.integration.integration.id,
    ]);
    const read = callAgentTool(
      token,
      "registered-canvas-read",
      {
        ref: formatDocumentRef(row.scaffold.projectSlug, row.document.seq),
      },
      "read",
    );
    const settled = Promise.allSettled([read]);
    try {
      await env.waitUntilBlocked(third, { operation: read });
      expect(
        await nowaitProbe(fourth, "SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
          row.scaffold.taskId,
        ]),
      ).toBe("acquired");
      await second.query("COMMIT");
      const response = await read;
      expect(response.result?.isError).not.toBe(true);
      expect(JSON.stringify(response)).toContain(row.document.title);
      expect(await deadlockCount(env, [third, second])).toBe(before);
    } finally {
      await second.query("ROLLBACK");
      await settled;
      setTestDb(first.db);
    }
  });

  function humanContext(
    db: AppDb,
    scaffold: Pick<Awaited<ReturnType<typeof scaffoldTask>>, "userId" | "accountId">,
  ) {
    return {
      db,
      session: {
        session: {
          id: "canvas-race-session",
          userId: scaffold.userId,
          expiresAt: new Date(Date.now() + 86_400_000),
          token: "canvas-race-token",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: scaffold.accountId,
        },
        user: {
          id: scaffold.userId,
          name: "Canvas race user",
          email: `canvas-${scaffold.userId}@example.test`,
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  function humanCaller(
    db: AppDb,
    scaffold: Pick<Awaited<ReturnType<typeof scaffoldTask>>, "userId" | "accountId">,
  ) {
    return documentRouter.createCaller(humanContext(db, scaffold));
  }

  async function callAgentTool(
    token: string,
    requestId: string,
    args: Record<string, string | number>,
    toolName = "update_document",
  ) {
    const response = await handleMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "mcp-protocol-version": "2024-11-05",
          "x-unc-client": "doc",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: requestId,
          method: "tools/call",
          params: { name: toolName, arguments: args },
        }),
      }),
    );
    return response.json() as Promise<{
      result?: { isError?: boolean; content?: { type: string; text: string }[] };
    }>;
  }

  function unchangedRead(row: Awaited<ReturnType<typeof seedEditableCanvas>>) {
    return (
      input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
    ): ProviderDocumentResult => ({
      scope: input.scope,
      entity: input.entity,
      providerActorExternalId: "U_CANVAS_REMOTE",
      providerRevisionToken: row.observation.providerRevisionToken ?? "exact-fixture",
      attribution: "untrusted_provider_data",
      data: {
        title: row.document.title,
        markdown: "",
        exactFingerprint: row.observation.providerRevisionToken ?? "exact-fixture",
        semanticFingerprint:
          row.observation.providerMetadata?.semanticFingerprint ?? "semantic-fixture",
        blocks: row.observation.providerMetadata?.blocks ?? [],
        losses: row.observation.providerMetadata?.losses ?? [],
        unresolvedContainers: false,
      },
    });
  }

  function mutableRemote(row: Awaited<ReturnType<typeof seedEditableCanvas>>) {
    let title = row.document.title;
    let blocks = (row.observation.providerMetadata?.blocks ?? []).map((block) => ({ ...block }));
    let changed = false;
    let sequence = 100;
    let mutations = 0;
    const fingerprint = () =>
      createHash("sha256").update(JSON.stringify({ title, blocks })).digest("hex");
    const read = (
      input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
    ): ProviderDocumentResult => ({
      scope: input.scope,
      entity: input.entity,
      providerActorExternalId: "U_CANVAS_REMOTE",
      providerRevisionToken: changed
        ? fingerprint()
        : (row.observation.providerRevisionToken ?? "exact-fixture"),
      attribution: "untrusted_provider_data",
      data: {
        title,
        markdown: blocks.map((block) => block.markdown).join("\n\n"),
        exactFingerprint: changed
          ? fingerprint()
          : (row.observation.providerRevisionToken ?? "exact-fixture"),
        semanticFingerprint: changed
          ? fingerprint()
          : (row.observation.providerMetadata?.semanticFingerprint ?? "semantic-fixture"),
        blocks,
        losses: [],
        unresolvedContainers: false,
      },
    });
    const mutate = dispatchFakeSlackAttempt(
      (
        input: Readonly<{
          scope: ProviderBindingIdentity;
          entity: ProviderEntityIdentity;
          mutation: JsonValue;
        }>,
      ): Promise<ProviderDocumentResult> => {
        const mutation = input.mutation;
        if (!isJsonObject(mutation)) {
          throw new Error("invalid test Canvas mutation");
        }
        const change = mutation.change ?? null;
        if (!isJsonObject(change)) throw new Error("invalid test Canvas mutation");
        mutations += 1;
        changed = true;
        if (change.operation === "rename") {
          const titleContent = change.title_content ?? null;
          if (!isJsonObject(titleContent) || typeof titleContent.markdown !== "string")
            throw new Error("invalid test rename");
          title = titleContent.markdown.replace(/\\(.)/g, "$1");
        } else if (change.operation === "delete") {
          blocks = blocks.filter((block) => block.id !== change.section_id);
        } else {
          const documentContent = change.document_content ?? null;
          if (!isJsonObject(documentContent) || typeof documentContent.markdown !== "string")
            throw new Error("invalid test content edit");
          const markdown = documentContent.markdown;
          // One canvas block per Markdown block, the way Slack stores a write.
          const written = (prefix: string) =>
            splitMarkdownBlocks(markdown).map((value) => ({
              id: `${prefix}_${String(++sequence)}`,
              tag: value.startsWith("#") ? "h2" : "p",
              markdown: value,
            }));
          if (change.operation === "replace" && typeof change.section_id === "string") {
            const at = blocks.findIndex((block) => block.id === change.section_id);
            if (at < 0) throw new Error("test Canvas target missing");
            const current = blocks[at];
            if (!current) throw new Error("test Canvas target missing");
            // A targeted replace keeps its anchor id and re-mints the rest of the
            // run, live-probed 2026-08-25.
            const [first, ...rest] = written("S_REMINT");
            blocks.splice(at, 1, ...(first ? [{ ...first, id: current.id }] : []), ...rest);
          } else if (change.operation === "replace") {
            blocks = written("S_REBUILD");
          } else {
            const inserted = written("S_INSERT");
            if (change.operation === "insert_at_start") blocks.unshift(...inserted);
            else if (
              (change.operation === "insert_before" || change.operation === "insert_after") &&
              typeof change.section_id === "string"
            ) {
              const at = blocks.findIndex((candidate) => candidate.id === change.section_id);
              if (at < 0) throw new Error("test Canvas insertion target missing");
              blocks.splice(at + (change.operation === "insert_after" ? 1 : 0), 0, ...inserted);
            } else blocks.push(...inserted);
          }
        }
        return Promise.resolve(read(input));
      },
    );
    return {
      read: (input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>) =>
        Promise.resolve(read(input)),
      mutate,
      get mutationCount() {
        return mutations;
      },
      /** The Canvas body as Slack holds it now. */
      get markdown() {
        return blocks.map((block) => block.markdown).join("\n\n");
      },
      replaceBody(contains: string, body: string) {
        const block = blocks.find((candidate) => candidate.markdown.includes(contains));
        if (!block) throw new Error("test Canvas body missing");
        block.markdown = body;
        changed = true;
      },
    };
  }

  async function expireCommandStep(commandId: string): Promise<void> {
    const [receipt] = await first.db
      .select({ id: integrationActionReceipts.id })
      .from(integrationActionReceipts)
      .where(eq(integrationActionReceipts.idempotencyKey, commandId));
    if (!receipt) throw new Error("missing command receipt");
    await first.db
      .update(integrationActionReceiptSteps)
      .set({ dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP` })
      .where(eq(integrationActionReceiptSteps.receiptId, receipt.id));
  }

  async function commandStep(commandId: string) {
    const [step] = await first.db
      .select({ step: integrationActionReceiptSteps, receiptId: integrationActionReceipts.id })
      .from(integrationActionReceiptSteps)
      .innerJoin(
        integrationActionReceipts,
        eq(integrationActionReceipts.id, integrationActionReceiptSteps.receiptId),
      )
      .where(eq(integrationActionReceipts.idempotencyKey, commandId));
    if (!step) throw new Error(`missing provider step for ${commandId}`);
    return step;
  }

  function mirrorRemote() {
    const client = createFakeSlackClient();
    const canvases = new Map<
      string,
      { title: string; blocks: { id: string; markdown: string }[] }
    >();
    let canvasSequence = 0;
    let blockSequence = 0;
    let readErrorOnce: string | undefined;
    let accessSetHook: (() => Promise<void>) | undefined;
    const json = (value: object) => JSON.parse(JSON.stringify(value)) as JsonValue;
    const visible = (markdown: string) => markdown.replace(/\\(.)/g, "$1").trim();
    const escape = (value: string) =>
      value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const newBlocks = (markdown: string) =>
      markdown.split("\n\n").map((value) => ({
        id: `S_PG_${String(++blockSequence)}`,
        markdown: value,
      }));
    client.canvasesCreate = dispatchFakeSlackAttempt((input) => {
      client.calls.push({ method: "canvases.create", args: json(input) });
      const canvasId = `F_CANVAS_PG_${String(++canvasSequence)}`;
      canvases.set(canvasId, {
        title: input.title,
        blocks: newBlocks(input.document_content.markdown),
      });
      return Promise.resolve({ canvasId });
    });
    client.canvasesDownloadHtml = dispatchFakeSlackAttempt((input) => {
      client.calls.push({ method: "canvases.download", args: json(input) });
      if (readErrorOnce) {
        const code = readErrorOnce;
        readErrorOnce = undefined;
        return Promise.reject(new SlackApiError("canvases.download", code));
      }
      const canvas = canvases.get(input.canvas_id);
      if (!canvas) return Promise.reject(new SlackApiError("canvases.download", "canvas_deleted"));
      const render = (block: { id: string; markdown: string }) => {
        const markdown = visible(block.markdown);
        const heading = /^(#{1,3})\s+(.*)$/.exec(markdown);
        if (heading)
          return `<h${String(heading[1]?.length ?? 1)} id="${block.id}">${escape(heading[2] ?? "")}</h${String(heading[1]?.length ?? 1)}>`;
        return `<p id="${block.id}">${escape(markdown).replace(/\n/g, "<br>")}</p>`;
      };
      return Promise.resolve({
        title: canvas.title,
        html: `<html><body><h1 id="S_TITLE">${escape(canvas.title)}</h1>${canvas.blocks.map(render).join("")}</body></html>`,
      });
    });
    client.canvasesSectionsLookup = dispatchFakeSlackAttempt((input) => {
      client.calls.push({ method: "canvases.sections.lookup", args: json(input) });
      const canvas = canvases.get(input.canvas_id);
      return Promise.resolve({ sections: canvas?.blocks.map((block) => ({ id: block.id })) ?? [] });
    });
    client.canvasesAccessSet = dispatchFakeSlackAttempt((input) => {
      client.calls.push({ method: "canvases.access.set", args: json(input) });
      return accessSetHook?.() ?? Promise.resolve();
    });
    client.canvasesAccessDelete = dispatchFakeSlackAttempt((input) => {
      client.calls.push({ method: "canvases.access.delete", args: json(input) });
      return Promise.resolve();
    });
    client.canvasesDelete = dispatchFakeSlackAttempt((input) => {
      client.calls.push({ method: "canvases.delete", args: json(input) });
      canvases.delete(input.canvas_id);
      return Promise.resolve();
    });
    return {
      client,
      setReadError(code: string) {
        readErrorOnce = code;
      },
      setAccessSetHook(hook: (() => Promise<void>) | undefined) {
        accessSetHook = hook;
      },
      editBody(contains: string, body: string) {
        const block = [...canvases.values()]
          .flatMap((canvas) => canvas.blocks)
          .find((candidate) => candidate.markdown.includes(contains));
        if (!block) throw new Error("missing mirror race body");
        block.markdown = body;
      },
    };
  }

  async function runMirrorPasses(
    db: AppDb,
    remote: ReturnType<typeof mirrorRemote>,
    count = 10,
  ): Promise<void> {
    for (let index = 0; index < count; index += 1) {
      await first.query(
        `UPDATE integration_action_receipt_steps SET dispatch_claim_expires_at=clock_timestamp()-interval '1 second' WHERE dispatch_claim_expires_at IS NOT NULL`,
      );
      for (const table of [
        "integration_action_receipt_steps",
        "document_bindings",
        "document_binding_work",
        "integration_outbox",
      ])
        await first.query(
          `UPDATE ${table} SET provider_dispatch_lease_until=clock_timestamp()-interval '1 second' WHERE provider_dispatch_lease_until IS NOT NULL`,
        );
      await runCanvasMirrorLanes(db, {
        now: () => new Date(Date.now() + (index + 1) * 60 * 60_000),
        clientFactory: () => remote.client,
      });
    }
  }

  async function seedMirrorDocument() {
    const scaffold = await scaffoldTask(first.db, {
      withoutCheckout: true,
      taskNumber: 9660,
      taskSlug: "editable-canvas-mirror-race",
    });
    const integration = await seedSlackIntegration(first.db, scaffold);
    await bindTaskToSlackConversation(first.db, scaffold, integration.binding);
    const ref = await seedSlackTaskChannel(first.db, scaffold, {
      channel: "C9660",
      ts: "1700000000.000001",
    });
    const document = await mcpCreateDocument(
      first.db,
      buildMcpSession(scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
      {
        title: "Postgres mirror recovery",
        body: "## Goal\n\nBefore provider boundary.",
        kind: "canvas",
        rationale: "Create the PostgreSQL mirror recovery fixture.",
      },
    );
    return { scaffold, integration, document, ref };
  }

  async function rotateReadCredential(row: Awaited<ReturnType<typeof seedEditableCanvas>>) {
    await second.query(
      "UPDATE account_integrations SET lifecycle_revision = lifecycle_revision + 1, access_revision = access_revision + 1 WHERE id = $1",
      [row.integration.integration.id],
    );
    await second.query(
      "UPDATE project_integrations SET binding_revision = binding_revision + 1 WHERE id = $1",
      [row.integration.binding.id],
    );
  }

  it.each(["before_admission", "original_lease"] as const)(
    "held old Canvas credential never charges a rotated credential (%s)",
    async (path) => {
      const row = await seedEditableCanvas();
      const captured = row.integration.integration;
      const rotate = () =>
        second.db.transaction(async (tx) => {
          await tx
            .update(accountIntegrations)
            .set({
              lifecycleRevision: sql`${accountIntegrations.lifecycleRevision}+1`,
              accessRevision: sql`${accountIntegrations.accessRevision}+1`,
            })
            .where(eq(accountIntegrations.id, captured.id));
          await tx
            .update(projectIntegrations)
            .set({ bindingRevision: sql`${projectIntegrations.bindingRevision}+1` })
            .where(eq(projectIntegrations.id, row.integration.binding.id));
          await bumpCredentialEpoch(tx, captured.accountId, `slack:${captured.id}`);
          await clearExternalFailureCauses(
            tx,
            { accountId: captured.accountId, credentialKey: `slack:${captured.id}` },
            "credential_change",
          );
        });

      const token = ulid();
      let calls = 0;
      const raw = createFakeSlackClient();
      let attempt: Awaited<ReturnType<typeof canvasProviderAttempt>> | undefined;
      if (path === "original_lease") {
        const op = await seedCanvasSystemOp(first.db, {
          accountId: captured.accountId,
          projectId: row.document.projectId,
          bindingId: row.binding.id,
          generation: 1,
          boundary: "dispatch_unknown",
          operation: "delete",
          accountIntegrationId: captured.id,
          projectIntegrationId: row.integration.binding.id,
          providerScopeId: row.binding.providerScopeId,
          integrationEntityId: row.entity.id,
          target: row.entity.externalId,
        });
        if (!op.step) throw new Error("missing original action step");
        await first.db
          .update(integrationActionReceiptSteps)
          .set({
            dispatchToken: token,
            dispatchClaimExpiresAt: sql`clock_timestamp()+interval '1 minute'`,
          })
          .where(eq(integrationActionReceiptSteps.id, op.step.id));
        const lease = await beginCanvasProviderDispatch(
          first.db,
          row.binding,
          row.entity.externalId,
          { kind: "action_step", id: op.step.id, receiptId: op.receipt.id, dispatchToken: token },
        );
        attempt = await canvasProviderAttempt(first.db, row.binding, row.entity.externalId, lease);
      }
      raw.filesInfoCanvas = async (input, options) => {
        await rotate();
        return dispatchFakeSlackAttempt(() => {
          calls++;
          return Promise.reject(new SlackApiError("files.info", "invalid_auth"));
        })(input, options);
      };
      const held = withSlackExternalClient(first.db, captured, "slack_canvas_sync", raw, {
        workKind: "document_bindings",
        workId: row.binding.id,
        leaseToken: token,
        projectId: row.document.projectId,
        taskId: row.document.taskId,
      });
      if (path === "before_admission") await rotate();
      await expect(
        held.filesInfoCanvas({ file: row.entity.externalId }, attempt),
      ).rejects.toBeInstanceOf(SlackExternalAdmissionSuperseded);
      expect(calls).toBe(path === "original_lease" ? 1 : 0);
      expect(
        await first.db
          .select()
          .from(externalFailureCauses)
          .where(eq(externalFailureCauses.credentialKey, `slack:${captured.id}`)),
      ).toEqual([]);
    },
  );

  it("an unlinked work row committed after a concurrent block settles before I/O and Retry revives it", async () => {
    const f = await seedMirrorDocument();
    await runCanvasSyncDrainLane(first.db);
    const [binding] = await first.db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.documentId, f.document.id));
    if (!binding) throw new Error("missing mirror binding");
    const [saved] = await first.db
      .delete(documentBindingWork)
      .where(eq(documentBindingWork.bindingId, binding.id))
      .returning();
    if (!saved) throw new Error("missing queued mirror work");
    const inserted = barrier();
    const mayCommit = barrier();
    const producer = second.db.transaction(async (tx) => {
      await tx.insert(documentBindingWork).values({
        ...saved,
        dirtySince: new Date(0),
        writtenAt: new Date(0),
        leaseToken: null,
        leaseExpiresAt: null,
      });
      inserted.release();
      await mayCommit.wait;
    });
    try {
      await inserted.wait;
      await expect(
        slackExternalCall(
          first.db,
          f.integration.integration,
          "slack_canvas_sync",
          "canvases.create",
          () => Promise.reject(new SlackApiError("canvases.create", "invalid_auth")),
        ),
      ).rejects.toThrow();
      expect(
        (await first.db.select().from(externalFailureBlockedWork)).some(
          (link) => link.workKind === "document_binding_work" && link.workId === saved.id,
        ),
      ).toBe(false);
    } finally {
      mayCommit.release();
      await producer;
    }
    const remote = mirrorRemote();
    const [claim] = await claimCanvasBindingWork(first.db, {
      limit: 1,
      now: new Date(Date.now() + 60_000),
    });
    expect(claim?.id).toBe(saved.id);
    if (!claim) throw new Error("unlinked blocked work was stranded");
    await runClaimedCanvasBindingWork(first.db, claim, { clientFactory: () => remote.client });
    expect(remote.client.callsTo("canvases.create")).toHaveLength(0);
    expect(
      (
        await first.db
          .select()
          .from(documentBindingWork)
          .where(eq(documentBindingWork.id, saved.id))
      )[0],
    ).toMatchObject({
      lastErrorCode: "external_cause_blocked",
      leaseToken: null,
      nextAttemptAt: null,
      dirtySince: null,
    });
    expect(
      (await first.db.select().from(externalFailureBlockedWork)).some(
        (link) => link.workKind === "document_binding_work" && link.workId === saved.id,
      ),
    ).toBe(true);
    await clearExternalFailureCauses(
      first.db,
      { accountId: f.scaffold.accountId, credentialKey: `slack:${f.integration.integration.id}` },
      "user_retry",
    );
    const [revived] = await claimCanvasBindingWork(first.db, {
      limit: 1,
      now: new Date(Date.now() + 60_000),
    });
    expect(revived?.id).toBe(saved.id);
    if (!revived) throw new Error("Retry did not revive work");
    await runClaimedCanvasBindingWork(first.db, revived, { clientFactory: () => remote.client });
    expect(remote.client.callsTo("canvases.create")).toHaveLength(1);
  });

  it("a block landing during mirror I/O is observed by release and settles the released work", async () => {
    const fixture = await seedMirrorDocument();
    const remote = mirrorRemote();
    const create = remote.client.canvasesCreate.bind(remote.client);
    let blocked = false;
    remote.client.canvasesCreate = async (...args) => {
      const result = await create(...args);
      if (!blocked) {
        blocked = true;
        await expect(
          slackExternalCall(
            second.db,
            fixture.integration.integration,
            "slack_canvas_sync",
            "canvases.create",
            () => Promise.reject(new SlackApiError("canvases.create", "invalid_auth")),
          ),
        ).rejects.toThrow();
        const [leased] = await second.db.select().from(documentBindingWork);
        expect(leased?.leaseToken).not.toBeNull();
      }
      return result;
    };
    await runMirrorPasses(first.db, remote, 2);
    expect(blocked).toBe(true);
    const work = await first.db.select().from(documentBindingWork);
    expect(work.length).toBeGreaterThan(0);
    for (const row of work)
      expect(row).toMatchObject({
        leaseToken: null,
        leaseExpiresAt: null,
        lastErrorCode: "external_cause_blocked",
        nextAttemptAt: null,
        dirtySince: null,
        writtenAt: null,
      });
    expect(
      (await first.db.select().from(externalFailureBlockedWork)).some(
        (link) => link.workKind === "document_binding_work",
      ),
    ).toBe(true);
  });

  it.each(["invalid_auth", "http_404"] as const)(
    "settles external Canvas pull %s without scheduled retry",
    async (code) => {
      const row = await seedEditableCanvas();
      let calls = 0;
      const input = {
        projectId: row.document.projectId,
        documentId: row.document.id,
        force: true,
        actor: { kind: "system" as const },
      };
      const readDocument = () => {
        calls++;
        return Promise.reject(new SlackApiError("private-provider-detail", code));
      };
      await expect(pullEditableSlackCanvas(first.db, input, { readDocument })).rejects.toThrow();
      const [binding] = await first.db
        .select()
        .from(documentBindings)
        .where(eq(documentBindings.id, row.binding.id));
      expect(binding).toMatchObject({ nextPullAt: null, pullLeaseToken: null });
      const [cause] = await first.db.select().from(externalFailureCauses);
      if (code === "invalid_auth") {
        expect(cause?.blockedAt).toBeInstanceOf(Date);
        expect(
          (await first.db.select().from(externalFailureBlockedWork)).find(
            (link) => link.workKind === "document_bindings" && link.workId === row.binding.id,
          ),
        ).toMatchObject({ taskId: row.document.taskId, projectId: row.document.projectId });
        expect(await pullEditableSlackCanvas(first.db, input, { readDocument })).toMatchObject({
          kind: "not_provider_backed",
        });
        expect(calls).toBe(1);
      } else {
        expect(cause).toBeUndefined();
      }
    },
  );

  it("a fresh read after credential rotation commits without rewriting binding creation revisions", async () => {
    const row = await seedEditableCanvas();
    await rotateReadCredential(row);
    const result = await pullEditableSlackCanvas(
      first.db,
      {
        projectId: row.document.projectId,
        documentId: row.document.id,
        force: true,
        actor: { kind: "system" },
      },
      {
        readDocument: (input, attempt) =>
          dispatchFakeSlackAttempt(() =>
            Promise.resolve({
              ...unchangedRead(row)(input),
              providerRevisionToken: "rotated-read",
              data: {
                title: row.document.title,
                blocks: [{ id: "S_ROTATED", tag: "p", markdown: "Fresh remote body." }],
                losses: [],
                unresolvedContainers: false,
                markdown: "Fresh remote body.",
                exactFingerprint: "rotated-read",
                semanticFingerprint: "rotated-body",
              },
            }),
          )(input, attempt),
      },
    );
    expect(result.kind).toBe("content_changed");
    const [document] = await first.db
      .select()
      .from(documents)
      .where(eq(documents.id, row.document.id));
    expect(document?.body).toBe("Fresh remote body.");
    const [binding] = await first.db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.id, row.binding.id));
    expect(binding?.lifecycleRevision).toBe(row.binding.lifecycleRevision);
    expect(binding?.projectBindingRevision).toBe(row.binding.projectBindingRevision);
  });

  it("rotation after a read's physical start refuses its commit atomically and a fresh read recovers", async () => {
    const row = await seedEditableCanvas();
    const input = {
      projectId: row.document.projectId,
      documentId: row.document.id,
      force: true,
      actor: { kind: "system" as const },
    };
    const changed = (scope: Parameters<ReturnType<typeof unchangedRead>>[0]) => ({
      ...unchangedRead(row)(scope),
      providerRevisionToken: "mid-read-rotation",
      data: {
        title: row.document.title,
        blocks: [{ id: "S_MID_ROTATION", tag: "p", markdown: "Only the fresh attempt commits." }],
        losses: [],
        unresolvedContainers: false,
        markdown: "Only the fresh attempt commits.",
        exactFingerprint: "mid-read-rotation",
        semanticFingerprint: "mid-read-body",
      },
    });
    const before = await first.db
      .select()
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    await expect(
      pullEditableSlackCanvas(first.db, input, {
        readDocument: async (scope, attempt) => {
          const result = await dispatchFakeSlackAttempt(() => Promise.resolve(changed(scope)))(
            scope,
            attempt,
          );
          await rotateReadCredential(row);
          return result;
        },
      }),
    ).rejects.toThrow(/authority|binding|lease/i);
    expect(
      await first.db
        .select()
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, row.document.id)),
    ).toEqual(before);
    expect(
      (await first.db.select().from(documents).where(eq(documents.id, row.document.id)))[0]?.body,
    ).toBe(row.document.body);
    await expect(
      pullEditableSlackCanvas(first.db, input, {
        readDocument: (scope, attempt) =>
          dispatchFakeSlackAttempt(() => Promise.resolve(changed(scope)))(scope, attempt),
      }),
    ).resolves.toMatchObject({ kind: "content_changed" });
  });

  it.each(
    (["account", "project", "none"] as const).flatMap((deletion) =>
      (["unchanged", "identity_changed", "content_changed"] as const).map((outcome) => ({
        deletion,
        outcome,
      })),
    ),
  )(
    "normal $outcome read commit obeys $deletion deletion authority atomically",
    async ({ deletion, outcome }) => {
      const row = await seedEditableCanvas();
      const read = unchangedRead(row);
      const snapshot = async () => ({
        document: (
          await first.db.select().from(documents).where(eq(documents.id, row.document.id))
        )[0],
        observations: await first.db
          .select()
          .from(documentObservations)
          .where(eq(documentObservations.documentId, row.document.id)),
        revisions: await first.db
          .select()
          .from(documentRevisions)
          .where(eq(documentRevisions.documentId, row.document.id)),
      });
      const before = await snapshot();
      const entered = barrier(),
        release = barrier();
      const pulling = pullEditableSlackCanvas(
        first.db,
        {
          projectId: row.document.projectId,
          documentId: row.document.id,
          force: true,
          actor: { kind: "system" },
        },
        {
          readDocument: async (input) => {
            const original = read(input);
            entered.release();
            await release.wait;
            if (outcome === "unchanged") return original;
            if (!isJsonObject(original.data)) throw new Error("fixture read missing data");
            const blocks = (row.observation.providerMetadata?.blocks ?? []).map((block, index) => ({
              ...block,
              id: `S_CHANGED_${String(index)}`,
              markdown:
                outcome === "content_changed" && block.markdown.includes("Ship safely.")
                  ? "Ship with a rollback."
                  : block.markdown,
            }));
            return {
              ...original,
              providerRevisionToken: "changed-read",
              data: {
                ...original.data,
                exactFingerprint: "changed-read",
                blocks,
                semanticFingerprint:
                  outcome === "content_changed"
                    ? "changed-semantic"
                    : (row.observation.providerMetadata?.semanticFingerprint ?? "semantic-fixture"),
              },
            };
          },
        },
      );
      const observed = Promise.allSettled([pulling]);
      await entered.wait;
      try {
        if (deletion === "account")
          await second.db.transaction((tx) =>
            markAccountHardDeletionStarted(tx, row.scaffold.accountId),
          );
        if (deletion === "project")
          await startProjectHardDeletion(second.db, [row.scaffold.projectId]);
      } finally {
        release.release();
      }
      const [settled] = await observed;
      if (deletion === "none") {
        if (settled.status === "rejected") throw settled.reason;
        expect(settled.value).toMatchObject({ kind: outcome });
      } else {
        expect(settled.status).toBe("rejected");
        expect(await snapshot()).toEqual(before);
      }
    },
    180_000,
  );

  const canvasCredentialClocks = [
    "project binding revision",
    "installation lifecycle revision",
  ] as const;

  async function advanceCanvasCredentialClock(
    row: Awaited<ReturnType<typeof seedEditableCanvas>>,
    clock: (typeof canvasCredentialClocks)[number],
  ) {
    if (clock === "project binding revision") {
      await second.query(
        "UPDATE project_integrations SET binding_revision = binding_revision + 1 WHERE id = $1",
        [row.integration.binding.id],
      );
    } else {
      await second.query(
        "UPDATE account_integrations SET lifecycle_revision = lifecycle_revision + 1 WHERE id = $1",
        [row.integration.integration.id],
      );
    }
  }

  async function expectCanvasDocumentUnchanged(
    row: Awaited<ReturnType<typeof seedEditableCanvas>>,
  ) {
    expect(
      (await first.db.select().from(documents).where(eq(documents.id, row.document.id)))[0],
    ).toMatchObject({
      body: row.document.body,
      version: row.document.version,
      currentRevisionId: row.document.currentRevisionId,
    });
  }

  it.each(canvasCredentialClocks)(
    "an action-step read refuses a stale Canvas when only the %s advances",
    async (clock) => {
      const row = await seedEditableCanvas();
      await advanceCanvasCredentialClock(row, clock);
      const readDocument = vi.fn();
      await expect(
        pullEditableSlackCanvas(
          first.db,
          {
            projectId: row.document.projectId,
            documentId: row.document.id,
            force: true,
            actor: { kind: "system" },
            providerActionStepClaim: {
              projectId: row.document.projectId,
              stepId: ulid(),
              receiptId: ulid(),
              dispatchToken: ulid(),
            },
          },
          { readDocument },
        ),
      ).resolves.toEqual({ kind: "not_provider_backed" });
      expect(readDocument).not.toHaveBeenCalled();
      await expectCanvasDocumentUnchanged(row);
    },
  );

  it.each(canvasCredentialClocks)(
    "the Canvas mutation loader refuses a stale binding when only the %s advances",
    async (clock) => {
      const row = await seedEditableCanvas();
      await advanceCanvasCredentialClock(row, clock);
      const read = unchangedRead(row);
      const readDocument = vi.fn((input: Parameters<typeof read>[0]) =>
        Promise.resolve(read(input)),
      );
      // The unclaimed read can refresh using the current credential. The
      // mutation loader must independently reject the older binding fence.
      await expect(
        reconcileEditableSlackCanvasReceipt(
          first.db,
          {
            projectId: row.document.projectId,
            documentId: row.document.id,
            baseRevisionId: row.document.currentRevisionId,
            baseObservationId: row.observation.id,
            commandId: ulid(),
            proposed: { title: row.document.title, body: row.document.body },
            actor: { kind: "user", userId: row.scaffold.userId },
          },
          { readDocument },
        ),
      ).rejects.toThrow("provider_document_unavailable");
      expect(readDocument).toHaveBeenCalledTimes(1);
      await expectCanvasDocumentUnchanged(row);
    },
  );

  it("coalesces simultaneous and repeated unchanged pulls without revision churn", async () => {
    const row = await seedEditableCanvas();
    const entered = barrier();
    const release = barrier();
    const read = unchangedRead(row);
    const firstPull = pullEditableSlackCanvas(
      first.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        force: true,
        actor: { kind: "system" },
      },
      {
        readDocument: async (input) => {
          entered.release();
          await release.wait;
          return read(input);
        },
      },
    );
    await entered.wait;

    await expect(
      pullEditableSlackCanvas(
        second.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          force: true,
          actor: { kind: "system" },
        },
        { readDocument: (input) => Promise.resolve(read(input)) },
      ),
    ).resolves.toEqual({ kind: "busy" });
    release.release();
    await expect(firstPull).resolves.toMatchObject({ kind: "unchanged" });

    const [beforeCount] = await first.db
      .select({ revisionsBefore: count() })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    if (!beforeCount) throw new Error("revision count missing");
    await expect(
      pullEditableSlackCanvas(
        first.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          force: true,
          actor: { kind: "system" },
        },
        { readDocument: (input) => Promise.resolve(read(input)) },
      ),
    ).resolves.toMatchObject({ kind: "unchanged" });
    const [afterCount] = await first.db
      .select({ revisionsAfter: count() })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    if (!afterCount) throw new Error("revision count missing");
    expect(afterCount.revisionsAfter).toBe(beforeCount.revisionsBefore);
  }, 180_000);

  it("arms and drains an observation intent when only Canvas block identity changes", async () => {
    const row = await seedEditableCanvas({ suffix: "identity", taskNumber: 9652 });
    const current = unchangedRead(row);
    const pulled = await pullEditableSlackCanvas(
      first.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        force: true,
        actor: { kind: "system" },
      },
      {
        readDocument: (input) => {
          const read = current(input);
          const metadata = row.observation.providerMetadata;
          return Promise.resolve({
            ...read,
            providerRevisionToken: "identity-only-change",
            data: {
              title: row.document.title,
              markdown: "",
              exactFingerprint: "identity-only-change",
              semanticFingerprint: metadata?.semanticFingerprint ?? "semantic-fixture",
              blocks: (metadata?.blocks ?? []).map((block, index) => ({
                ...block,
                id: `S_IDENTITY_${String(index + 1)}`,
              })),
              losses: metadata?.losses ?? [],
              unresolvedContainers: false,
            },
          });
        },
      },
    );
    expect(pulled).toMatchObject({ kind: "identity_changed", semanticChanged: false });
    if (pulled.kind !== "identity_changed") throw new Error("identity observation missing");
    const intents = await first.db
      .select({
        source: resultInputInvalidationIntents.source,
        observationId: resultInputInvalidationIntents.observationId,
        consumedAt: resultInputInvalidationIntents.consumedAt,
      })
      .from(resultInputInvalidationIntents)
      .where(eq(resultInputInvalidationIntents.observationId, pulled.observationId));
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({
      source: "provider_observation",
      observationId: pulled.observationId,
    });
    expect(intents[0]?.consumedAt).toBeInstanceOf(Date);
  }, 180_000);

  it("merges two human editors by region and gives Slack the overlapping winner", async () => {
    const row = await seedPublicEditableCanvas({ suffix: "human_editors", taskNumber: 9750 });
    const callerA = humanCaller(first.db, row.scaffold);
    const callerB = humanCaller(second.db, row.scaffold);
    const baseBody = row.document.body;
    expect(baseBody).toContain("## Safety\n\nKeep the human edit.");
    const before = inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit;
    const titleSave = await callerA.providerUpdate({
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      revisionId: row.document.currentRevisionId,
      observationId: row.observation.id,
      commandId: "human-editor-title",
      title: "Title from editor A",
      body: baseBody,
      rationale: "Editor A changes only the title.",
    });
    expect(titleSave.kind).toBe("saved");
    const bodySave = await callerB.providerUpdate({
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      revisionId: row.document.currentRevisionId,
      observationId: row.observation.id,
      commandId: "human-editor-body",
      title: row.document.title,
      body: baseBody.replace("## Safety", "## Safety from editor B"),
      rationale: "Editor B changes a separate line of the body.",
    });
    expect(bodySave.kind).toBe("saved");
    const [merged] = await first.db
      .select()
      .from(documents)
      .where(eq(documents.id, row.document.id));
    expect(merged?.title).toBe("Title from editor A");
    expect(merged?.body).toContain("## Safety from editor B\n\nKeep the human edit.");
    expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBeGreaterThan(before);

    const overlapBase = {
      revisionId: merged?.currentRevisionId ?? "",
      observationId: bodySave.kind === "saved" ? bodySave.observationId : "",
    };
    const overlapBody = merged?.body ?? "";
    const winner = await callerA.providerUpdate({
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      ...overlapBase,
      commandId: "human-overlap-winner",
      title: "Slack winner from editor A",
      body: overlapBody,
      rationale: "Editor A wins the title race.",
    });
    expect(winner.kind).toBe("saved");
    const afterWinner = inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit;
    const loser = await callerB.providerUpdate({
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      ...overlapBase,
      commandId: "human-overlap-loser",
      title: "Conflicting editor B title",
      body: overlapBody,
      rationale: "Editor B races on the same title.",
    });
    expect(loser.kind).toBe("conflict");
    if (loser.kind === "saved" || loser.kind === "stale_version") {
      throw new Error("overlapping editor unexpectedly saved");
    }
    expect(loser.slackLatest.title).toBe("Slack winner from editor A");
    expect(loser.conflicts).toEqual([
      {
        kind: "title",
        base: "Title from editor A",
        latest: "Slack winner from editor A",
        proposal: "Conflicting editor B title",
      },
    ]);
    expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(afterWinner);
    const [finalDocument] = await first.db
      .select()
      .from(documents)
      .where(eq(documents.id, row.document.id));
    expect(finalDocument?.title).toBe("Slack winner from editor A");
    const [revisionCount] = await first.db
      .select({ value: count() })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    const [observationCount] = await first.db
      .select({ value: count() })
      .from(documentObservations)
      .where(eq(documentObservations.documentId, row.document.id));
    // Creation plus the three saves. The fixture's first pull reads back the
    // created revision unchanged, so it records an observation, not a revision.
    expect(revisionCount?.value).toBeGreaterThanOrEqual(4);
    expect(observationCount?.value).toBeGreaterThanOrEqual(4);
  }, 180_000);

  it("imports a racing Slack human edit before an unc human save", async () => {
    const row = await seedPublicEditableCanvas({ suffix: "slack_human", taskNumber: 9751 });
    const caller = humanCaller(first.db, row.scaffold);
    const body = row.document.body;
    applyEnvGatedSlackFakeCanvasHumanEdit(row.fakeStateId, row.canvasId, {
      operation: "replace_matching_block",
      containsText: "Keep the human edit",
      markdown: "Keep the human edit and the Slack clarification.",
    });
    const before = inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit;
    const saved = await caller.providerUpdate({
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      revisionId: row.document.currentRevisionId,
      observationId: row.observation.id,
      commandId: "slack-human-versus-unc-save",
      title: "unc title after Slack edit",
      body,
      rationale: "Preserve Slack while saving the unc title.",
    });
    expect(saved.kind).toBe("saved");
    const [finalDocument] = await first.db
      .select({ title: documents.title, body: documents.body })
      .from(documents)
      .where(eq(documents.id, row.document.id));
    expect(finalDocument?.title).toBe("unc title after Slack edit");
    expect(finalDocument?.body).toContain("Keep the human edit and the Slack clarification.");
    // One rename and nothing else: the Slack edit merged in, so no body block
    // needed rewriting.
    expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(before + 1);
  }, 180_000);

  it.each(["pull", "save"] as const)(
    "fences a public human %s when membership is revoked at provider I/O",
    async (operation) => {
      const row = await seedPublicEditableCanvas({
        suffix: `member_${operation}`,
        taskNumber: operation === "pull" ? 9752 : 9753,
      });
      const memberUserId = `user_canvas_member_${operation}`;
      const memberId = `member_canvas_member_${operation}`;
      await first.db.insert(users).values({
        id: memberUserId,
        name: "Canvas member",
        email: `canvas-member-${operation}@example.test`,
        emailVerified: true,
      });
      await first.db.insert(members).values({
        id: memberId,
        organizationId: row.scaffold.accountId,
        userId: memberUserId,
        role: "member",
        createdAt: new Date(),
      });
      const memberCaller = humanCaller(first.db, {
        userId: memberUserId,
        accountId: row.scaffold.accountId,
      });
      const ownerMemberCaller = memberRouter.createCaller(humanContext(first.db, row.scaffold));
      const entered = barrier();
      const release = barrier();
      setEnvGatedSlackFakeHooks(row.fakeStateId, {
        ...(operation === "pull"
          ? {
              beforeCanvasDownload: async () => {
                entered.release();
                await release.wait;
              },
            }
          : {
              beforeCanvasEdit: async () => {
                entered.release();
                await release.wait;
              },
            }),
      });
      const body = row.document.body;
      const [beforeRevisionCount] = await first.db
        .select({ value: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, row.document.id));
      const [beforeObservationCount] = await first.db
        .select({ value: count() })
        .from(documentObservations)
        .where(eq(documentObservations.documentId, row.document.id));
      const command =
        operation === "pull"
          ? memberCaller.providerPull({
              projectId: row.scaffold.projectId,
              documentId: row.document.id,
            })
          : memberCaller.providerUpdate({
              projectId: row.scaffold.projectId,
              documentId: row.document.id,
              revisionId: row.document.currentRevisionId,
              observationId: row.observation.id,
              commandId: "member-revoked-during-save",
              title: "Member title that cannot commit",
              body,
              rationale: "Prove membership remains live through confirmation.",
            });
      await entered.wait;
      await ownerMemberCaller.remove({ accountId: row.scaffold.accountId, memberId });
      release.release();
      await expect(command).rejects.toThrow(/authority|access|member|provider/i);
      expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(
        operation === "save" ? 1 : 0,
      );
      const [finalDocument] = await first.db
        .select()
        .from(documents)
        .where(eq(documents.id, row.document.id));
      expect(finalDocument?.title).toBe(row.document.title);
      expect(await first.db.select().from(members).where(eq(members.id, memberId))).toHaveLength(0);
      const [afterRevisionCount] = await first.db
        .select({ value: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, row.document.id));
      const [afterObservationCount] = await first.db
        .select({ value: count() })
        .from(documentObservations)
        .where(eq(documentObservations.documentId, row.document.id));
      expect(afterRevisionCount?.value).toBe(beforeRevisionCount?.value);
      expect(afterObservationCount?.value).toBe(beforeObservationCount?.value);
    },
    180_000,
  );

  it.each(["generation", "cycle", "task"] as const)(
    "fences an MCP agent edit when its %s changes during the provider pull",
    async (authority) => {
      const row = await seedPublicEditableCanvas({
        suffix: `agent_${authority}`,
        taskNumber: authority === "generation" ? 9754 : authority === "cycle" ? 9755 : 9756,
      });
      const { runtimeId } = await createTestRuntime(first.db, {
        accountId: row.scaffold.accountId,
      });
      await first.db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, row.scaffold.coordinator.id));
      const token = await signMcpJwt(
        {
          sub: row.scaffold.coordinator.wireName,
          task: formatTaskSessionClaimForTest(row.scaffold.taskNumber),
          projectId: row.scaffold.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const entered = barrier();
      const release = barrier();
      setEnvGatedSlackFakeHooks(row.fakeStateId, {
        beforeCanvasDownload: async () => {
          entered.release();
          await release.wait;
        },
      });
      const before = inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit;
      const [beforeRevisionCount] = await first.db
        .select({ value: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, row.document.id));
      const [beforeObservationCount] = await first.db
        .select({ value: count() })
        .from(documentObservations)
        .where(eq(documentObservations.documentId, row.document.id));
      const command = callAgentTool(token, `agent-${authority}-race`, {
        ref: formatDocumentRevisionRef(
          row.scaffold.projectSlug,
          row.document.seq,
          row.document.version,
        ),
        title: "Agent title that cannot commit",
        rationale: "Prove agent authority at the provider boundary.",
      });
      await Promise.race([
        entered.wait,
        command.then((response) => {
          throw new Error(
            `MCP edit returned before provider I/O: ${JSON.stringify(response.result ?? response)}`,
          );
        }),
      ]);
      if (authority === "generation") {
        await second.db
          .update(agents)
          .set({ executionGeneration: 1 })
          .where(eq(agents.id, row.scaffold.coordinator.id));
      } else if (authority === "cycle") {
        await second.db
          .update(taskStates)
          .set({ cycle: 2 })
          .where(eq(taskStates.taskId, row.scaffold.taskId));
      } else {
        await second.db.delete(tasks).where(eq(tasks.id, row.scaffold.taskId));
      }
      release.release();
      const response = await command;
      expect(response.result?.isError).toBe(true);
      expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(before);
      const [finalDocument] = await first.db
        .select()
        .from(documents)
        .where(eq(documents.id, row.document.id));
      expect(finalDocument?.title).toBe(row.document.title);
      const [afterRevisionCount] = await first.db
        .select({ value: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, row.document.id));
      const [afterObservationCount] = await first.db
        .select({ value: count() })
        .from(documentObservations)
        .where(eq(documentObservations.documentId, row.document.id));
      expect(afterRevisionCount?.value).toBe(beforeRevisionCount?.value);
      expect(afterObservationCount?.value).toBe(beforeObservationCount?.value);
    },
    180_000,
  );

  it("fences a public pull when account deletion wins during provider I/O", async () => {
    const row = await seedPublicEditableCanvas({ suffix: "account_delete", taskNumber: 9757 });
    await first.db
      .update(members)
      .set({ role: "owner" })
      .where(
        and(
          eq(members.organizationId, row.scaffold.accountId),
          eq(members.userId, row.scaffold.userId),
        ),
      );
    const fakeClient = createEnvGatedSlackClient(row.integration.integration, row.fakeStateId);
    await fakeClient.canvasesAccessSet({
      canvas_id: row.canvasId,
      access_level: "write",
      channel_ids: ["C_ACCOUNT_DELETE"],
    });
    // A mirror converted to editable: the document's one owned binding, whose
    // Slack state row records the conversion. The unstarted mirror binding the
    // document got at creation gives way to it.
    await first.db
      .delete(documentBindings)
      .where(
        and(
          eq(documentBindings.documentId, row.document.id),
          eq(documentBindings.origin, "owned"),
          eq(documentBindings.state, "provisioning"),
        ),
      );
    await first.db
      .update(documentBindings)
      .set({ origin: "owned" })
      .where(eq(documentBindings.id, row.binding.id));
    await first.db.insert(slackCanvasBindingState).values({
      bindingId: row.binding.id,
      projectId: row.scaffold.projectId,
      generation: 1,
      mirrorStatus: "active",
      refId: "ref_account_delete",
      conversionPhase: "editable",
      conversionObservationId: row.observation.id,
    });
    await seedCanvasSystemOp(first.db, {
      accountId: row.scaffold.accountId,
      projectId: row.scaffold.projectId,
      bindingId: row.binding.id,
      generation: 1,
      boundary: "confirmed",
      accountIntegrationId: row.integration.integration.id,
      projectIntegrationId: row.integration.binding.id,
      providerScopeId: row.binding.providerScopeId,
      integrationEntityId: row.entity.id,
      target: row.canvasId,
      principal: { kind: "channel", id: "C_ACCOUNT_DELETE" },
      intent: "grant",
    });
    const caller = humanCaller(first.db, row.scaffold);
    const accountCaller = accountRouter.createCaller(humanContext(first.db, row.scaffold));
    const entered = barrier();
    const release = barrier();
    setEnvGatedSlackFakeHooks(row.fakeStateId, {
      beforeCanvasDownload: async () => {
        entered.release();
        await release.wait;
      },
    });
    const pulling = caller.providerPull({
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
    });
    await entered.wait;
    try {
      // The pull's live dispatch lease defers the accepted deletion.
      await expect(accountCaller.delete({ accountId: row.scaffold.accountId })).resolves.toEqual({
        status: "deleting",
      });
      expect(
        await first.db.select().from(projects).where(eq(projects.id, row.scaffold.projectId)),
      ).toHaveLength(1);
    } finally {
      release.release();
    }
    await expect(pulling).rejects.toThrow();
    for (const table of [
      "integration_action_receipt_steps",
      "document_bindings",
      "document_binding_work",
      "integration_outbox",
    ])
      await first.query(
        `UPDATE ${table} SET provider_dispatch_lease_until=clock_timestamp()-interval '1 second' WHERE project_id=$1`,
        [row.scaffold.projectId],
      );
    // Completion follows the settled pull's lease at once; the deletion clock is untouched.
    await expect(accountCaller.delete({ accountId: row.scaffold.accountId })).resolves.toEqual({
      status: "deleted",
    });
    expect(
      await first.db.select().from(projects).where(eq(projects.id, row.scaffold.projectId)),
    ).toHaveLength(0);
    const fake = inspectEnvGatedSlackFake(row.fakeStateId);
    expect(fake.total.canvasesDelete + fake.total.canvasesAccessDelete).toBeGreaterThan(0);
  }, 180_000);

  it("rejects a pull read-back after revocation changes provider authority", async () => {
    const row = await seedEditableCanvas();
    const entered = barrier();
    const release = barrier();
    const read = unchangedRead(row);
    const pulling = pullEditableSlackCanvas(
      first.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        force: true,
        actor: { kind: "system" },
      },
      {
        readDocument: async (input) => {
          entered.release();
          await release.wait;
          return read(input);
        },
      },
    );
    await entered.wait;
    await second.db
      .update(projectIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "access_revoked" })
      .where(eq(projectIntegrations.id, row.integration.binding.id));
    release.release();
    await expect(pulling).rejects.toThrow("provider_pull_authority_stale");
  }, 180_000);

  it.each(["unchanged", "changed"] as const)(
    "document.get serves the stored projection when the Canvas becomes unavailable during a %s download",
    async (content) => {
      const row = await seedPublicEditableCanvas({
        suffix: `gone_${content}`,
        taskNumber: content === "unchanged" ? 9761 : 9762,
      });
      if (content === "changed") {
        applyEnvGatedSlackFakeCanvasHumanEdit(row.fakeStateId, row.canvasId, {
          operation: "replace_matching_block",
          containsText: "Keep the human edit",
          markdown: "Slack edit that lands after the Canvas went unavailable.",
        });
      }
      const entered = barrier();
      const release = barrier();
      setEnvGatedSlackFakeHooks(row.fakeStateId, {
        beforeCanvasDownload: async () => {
          entered.release();
          await release.wait;
        },
      });
      const reading = humanCaller(first.db, row.scaffold).get({
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
      });
      await entered.wait;
      await second.db
        .update(integrationEntities)
        .set({ availability: "unavailable" })
        .where(eq(integrationEntities.id, row.entity.id));
      release.release();
      const view = await reading;
      expect(view.revision.id).toBe(row.document.currentRevisionId);
      const [stored] = await first.db
        .select({ currentRevisionId: documents.currentRevisionId, body: documents.body })
        .from(documents)
        .where(eq(documents.id, row.document.id));
      expect(stored?.currentRevisionId).toBe(row.document.currentRevisionId);
      expect(stored?.body).toBe(row.document.body);
    },
    180_000,
  );

  it("imports a human replacement of a block run with the ids Slack re-minted for it", async () => {
    const row = await seedEditableCanvas();
    // A person rewrote the Safety run in Slack: its blocks carry NEW ids, and
    // the next targeted write has to resolve them from this observation.
    const observed = row.observation.providerMetadata?.blocks ?? [];
    const safetyIndex = observed.findIndex((block) => block.markdown === "## Safety");
    if (safetyIndex < 0) throw new Error("Safety heading fixture missing");
    let replacement = 0;
    const blocks = observed.map((block, index) => {
      if (index < safetyIndex) return block;
      replacement += 1;
      return {
        ...block,
        id: `S_REMOTE_${String(replacement)}`,
        markdown:
          block.tag === "p" ? "Keep the human edit and the remote clarification." : block.markdown,
      };
    });
    const read = (
      input: Readonly<{ scope: ProviderBindingIdentity; entity: ProviderEntityIdentity }>,
    ): ProviderDocumentResult => ({
      scope: input.scope,
      entity: input.entity,
      providerActorExternalId: "U_CANVAS_REMOTE",
      providerRevisionToken: "remote-replacement-exact",
      attribution: "untrusted_provider_data",
      data: {
        title: row.document.title,
        markdown: blocks.map((block) => block.markdown).join("\n\n"),
        exactFingerprint: "remote-replacement-exact",
        semanticFingerprint: "remote-replacement-semantic",
        blocks,
        losses: [],
        unresolvedContainers: false,
      },
    });
    await expect(
      pullEditableSlackCanvas(
        first.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          force: true,
          actor: { kind: "system" },
        },
        { readDocument: (input) => Promise.resolve(read(input)) },
      ),
    ).resolves.toMatchObject({ kind: "content_changed" });

    const [savedDocument] = await first.db
      .select({ body: documents.body, currentRevisionId: documents.currentRevisionId })
      .from(documents)
      .where(eq(documents.id, row.document.id))
      .limit(1);
    expect(savedDocument?.body).toBe(
      "## Goal\n\nShip safely.\n\n## Safety\n\nKeep the human edit and the remote clarification.",
    );
    expect(savedDocument?.currentRevisionId).not.toBe(row.document.currentRevisionId);
    const [binding] = await first.db
      .select({ observation: documentObservations })
      .from(documentBindings)
      .innerJoin(
        documentObservations,
        eq(documentObservations.id, documentBindings.currentObservationId),
      )
      .where(eq(documentBindings.id, row.binding.id))
      .limit(1);
    expect(binding?.observation.documentRevisionId).toBe(savedDocument?.currentRevisionId);
    expect(binding?.observation.providerMetadata?.blocks.map((block) => block.id)).toEqual([
      ...observed.slice(0, safetyIndex).map((block) => block.id),
      "S_REMOTE_1",
      "S_REMOTE_2",
    ]);
  }, 180_000);

  it("refuses pulls after health or selected-project access is removed", async () => {
    const row = await seedEditableCanvas();
    let reads = 0;
    const read = unchangedRead(row);
    await first.db
      .update(slackInstallationSecrets)
      .set({ healthError: "revoked in fixture" })
      .where(eq(slackInstallationSecrets.accountIntegrationId, row.integration.integration.id));
    await expect(
      pullEditableSlackCanvas(
        first.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          force: true,
          actor: { kind: "system" },
        },
        {
          readDocument: (input) => {
            reads += 1;
            return Promise.resolve(read(input));
          },
        },
      ),
    ).resolves.toEqual({ kind: "not_provider_backed" });
    expect(reads).toBe(0);

    await first.db
      .update(slackInstallationSecrets)
      .set({ healthError: null })
      .where(eq(slackInstallationSecrets.accountIntegrationId, row.integration.integration.id));
    await first.db
      .update(accountIntegrations)
      .set({ accessMode: "selected_projects" })
      .where(eq(accountIntegrations.id, row.integration.integration.id));
    await first.db
      .delete(accountIntegrationProjects)
      .where(
        and(
          eq(accountIntegrationProjects.accountIntegrationId, row.integration.integration.id),
          eq(accountIntegrationProjects.projectId, row.scaffold.projectId),
        ),
      );
    await expect(
      pullEditableSlackCanvas(
        first.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          force: true,
          actor: { kind: "system" },
        },
        {
          readDocument: (input) => {
            reads += 1;
            return Promise.resolve(read(input));
          },
        },
      ),
    ).resolves.toEqual({ kind: "not_provider_backed" });
    expect(reads).toBe(0);
  }, 180_000);

  it("converges a sanitized rename and two block edits, then replays its exact result", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const proposed = row.document.body
      .replace("Ship safely.", "Ship the multi-region save.")
      .replace("Keep the human edit.", "Keep the human edit and the unc clarification.");
    const command = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      baseRevisionId: row.document.currentRevisionId,
      baseObservationId: row.observation.id,
      commandId: "canvas-multi-block-command",
      rationale: "Apply the reviewed multi-region Canvas update.",
      proposed: { title: "*Editable* _race_ spec", body: proposed },
      actor: { kind: "user" as const, userId: row.scaffold.userId },
    };
    const saved = await mutateEditableSlackCanvas(first.db, command, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
    });
    // One rename, then one targeted replace per changed block.
    expect(saved).toMatchObject({ kind: "saved", appliedSteps: 3 });
    if (saved.kind !== "saved") throw new Error("multi-region save did not complete");
    const [savedRevision] = await first.db
      .select({ rationale: documentRevisions.rationale, body: documentRevisions.canonicalMarkdown })
      .from(documentRevisions)
      .where(eq(documentRevisions.id, saved.revisionId));
    expect(savedRevision?.rationale).toBe("Apply the reviewed multi-region Canvas update.");
    expect(savedRevision?.body).toBe(proposed);
    expect(remote.mutationCount).toBe(3);
    const [receipt] = await first.db
      .select({ id: integrationActionReceipts.id })
      .from(integrationActionReceipts)
      .where(eq(integrationActionReceipts.idempotencyKey, command.commandId));
    if (!receipt) throw new Error("missing multi-block receipt");
    const steps = await first.db
      .select()
      .from(integrationActionReceiptSteps)
      .where(eq(integrationActionReceiptSteps.receiptId, receipt.id))
      .orderBy(integrationActionReceiptSteps.sequence);
    expect(
      steps.map((step) => [
        step.logicalRegionKind,
        isJsonObject(step.logicalIntent) ? step.logicalIntent.action : null,
        step.providerTargetId,
      ]),
    ).toEqual([
      ["title", "rename", null],
      ["body", "replace_run", "S_2"],
      ["body", "replace_run", "S_4"],
    ]);
    // A body region is named by its anchor block and intent, hashed; the title
    // is the one region with a fixed name.
    expect(steps[0]?.logicalRegionId).toBe("title");
    expect(steps.slice(1).every((step) => /^[a-f0-9]{64}$/.test(step.logicalRegionId))).toBe(true);
    expect(new Set(steps.map((step) => step.logicalRegionId)).size).toBe(3);

    remote.replaceBody("unc clarification", "A later overlapping Slack edit.");
    const replayed = await mutateEditableSlackCanvas(first.db, command, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
    });
    expect(replayed).toEqual(saved);
    expect(remote.mutationCount).toBe(3);

    const otherUserId = "user_canvas_receipt_replay";
    await first.db.insert(users).values({
      id: otherUserId,
      name: "Receipt replay user",
      email: "canvas-receipt-replay@example.test",
    });
    await first.db.insert(members).values({
      id: "member_canvas_receipt_replay",
      organizationId: row.scaffold.accountId,
      userId: otherUserId,
      role: "member",
      createdAt: new Date(),
    });
    await expect(
      mutateEditableSlackCanvas(
        first.db,
        { ...command, actor: { kind: "user", userId: otherUserId } },
        { readDocument: remote.read, mutateDocument: remote.mutate },
      ),
    ).rejects.toThrow("provider_receipt_conflict");
    expect(remote.mutationCount).toBe(3);
  }, 180_000);

  it("reruns the merge after the immediate pull and preserves a non-overlapping Slack edit", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    let reads = 0;
    const outcome = await mutateEditableSlackCanvas(
      first.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        baseRevisionId: row.document.currentRevisionId,
        baseObservationId: row.observation.id,
        commandId: "canvas-second-merge-non-overlap",
        proposed: {
          title: row.document.title,
          body: body.replace("Keep the human edit.", "unc changed Safety."),
        },
        actor: { kind: "user", userId: row.scaffold.userId },
      },
      {
        readDocument: (input) => {
          reads += 1;
          if (reads === 2) remote.replaceBody("Ship safely", "Slack changed Goal.");
          return remote.read(input);
        },
        mutateDocument: remote.mutate,
      },
    );
    expect(outcome).toMatchObject({ kind: "saved", appliedSteps: 1 });
    const [saved] = await first.db
      .select({ body: documents.body })
      .from(documents)
      .where(eq(documents.id, row.document.id));
    expect(saved?.body).toBe("## Goal\n\nSlack changed Goal.\n\n## Safety\n\nunc changed Safety.");
    expect(remote.mutationCount).toBe(1);
  }, 180_000);

  it("returns a conflict without dispatch when the immediate pull overlaps the unc edit", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    let reads = 0;
    const outcome = await mutateEditableSlackCanvas(
      first.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        baseRevisionId: row.document.currentRevisionId,
        baseObservationId: row.observation.id,
        commandId: "canvas-second-merge-overlap",
        proposed: {
          title: row.document.title,
          body: body.replace("Keep the human edit.", "unc changed Safety."),
        },
        actor: { kind: "user", userId: row.scaffold.userId },
      },
      {
        readDocument: (input) => {
          reads += 1;
          if (reads === 2) remote.replaceBody("Keep the human edit", "Slack changed Safety.");
          return remote.read(input);
        },
        mutateDocument: remote.mutate,
      },
    );
    expect(outcome).toMatchObject({
      kind: "conflict",
      slackLatest: { body: "## Goal\n\nShip safely.\n\n## Safety\n\nSlack changed Safety." },
      conflicts: [
        {
          kind: "body",
          baseStart: 6,
          baseEnd: 7,
          latest: "Slack changed Safety.",
          proposal: "unc changed Safety.",
        },
      ],
    });
    expect(remote.mutationCount).toBe(0);
  }, 180_000);

  it("sends no mutation when a mandatory pull lease is busy", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const entered = barrier();
    const release = barrier();
    const pulling = pullEditableSlackCanvas(
      first.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        force: true,
        actor: { kind: "system" },
      },
      {
        readDocument: async (input) => {
          entered.release();
          await release.wait;
          return remote.read(input);
        },
      },
    );
    await entered.wait;
    const body = row.document.body;
    // The required pull's 45 s budget elapses on a fake clock.
    const clock = useFakeContentionClock();
    try {
      await expect(
        mutateEditableSlackCanvas(
          second.db,
          {
            projectId: row.scaffold.projectId,
            documentId: row.document.id,
            baseRevisionId: row.document.currentRevisionId,
            baseObservationId: row.observation.id,
            commandId: "canvas-busy-pull-command",
            proposed: { title: row.document.title, body },
            actor: { kind: "user", userId: row.scaffold.userId },
          },
          { readDocument: remote.read, mutateDocument: remote.mutate },
        ),
      ).rejects.toThrow(CanvasPullBusyError);
      expect(clock.elapsed()).toBe(45_000);
    } finally {
      clock.restore();
    }
    expect(remote.mutationCount).toBe(0);
    release.release();
    await pulling;
  }, 180_000);

  it("claims a background batch once and starts provider reads concurrently", async () => {
    const firstRow = await seedEditableCanvas({ suffix: "batch_a", taskNumber: 9652 });
    const secondRow = await seedEditableCanvas({ suffix: "batch_b", taskNumber: 9653 });
    const dueAt = new Date(Date.now() - 60_000);
    await first.db
      .update(documentBindings)
      .set({ nextPullAt: dueAt })
      .where(eq(documentBindings.id, firstRow.binding.id));
    await first.db
      .update(documentBindings)
      .set({ nextPullAt: dueAt })
      .where(eq(documentBindings.id, secondRow.binding.id));
    const reads = new Map([
      ["F_CANVAS_RACE_BATCH_A", unchangedRead(firstRow)],
      ["F_CANVAS_RACE_BATCH_B", unchangedRead(secondRow)],
    ]);
    const bothEntered = barrier();
    const release = barrier();
    let entered = 0;
    const sweep = runCanvasPullLane(first.db, new Date(), {
      readDocument: async (input) => {
        entered += 1;
        if (entered === 2) bothEntered.release();
        await release.wait;
        const read = reads.get(input.entity.externalId);
        if (!read) throw new Error("unexpected batch Canvas");
        return read(input);
      },
    });
    try {
      // Serialized reads never release the barrier; the test timeout is the bound.
      await Promise.race([
        bothEntered.wait,
        sweep.then(() => {
          throw new Error("Canvas pull finished before every read entered");
        }),
      ]);
    } finally {
      release.release();
    }
    await expect(sweep).resolves.toEqual({ processed: 2 });
    expect(entered).toBe(2);
  }, 180_000);

  it("keeps due claims bounded at 1 and 32 documents", async () => {
    const queries: string[] = [];
    const measured = await env.session("Canvas scale measurement", {
      onQuery: (query) => queries.push(query),
    });
    const at = new Date();
    const dueAt = new Date(at.getTime() - 60_000);
    const firstRow = await seedEditableCanvas({ suffix: "scale_00", taskNumber: 9700 });
    await first.db
      .update(documentBindings)
      .set({ nextPullAt: dueAt })
      .where(eq(documentBindings.id, firstRow.binding.id));

    const countOrchestrationQueries = () => ({
      claims: queries.filter(
        (query) => query.includes('from "document_bindings"') && query.includes("skip locked"),
      ).length,
      leaseUpdates: queries.filter(
        (query) =>
          query.startsWith('update "document_bindings" set') &&
          query.includes('"pull_lease_token"') &&
          query.includes('"id" in ('),
      ).length,
    });

    await expect(
      runCanvasPullLane(measured.db, at, {
        readDocument: (input) => Promise.resolve(unchangedRead(firstRow)(input)),
      }),
    ).resolves.toEqual({ processed: 1 });
    expect(countOrchestrationQueries()).toEqual({ claims: 1, leaseUpdates: 1 });

    const eligible = [firstRow];
    for (let index = 1; index < 32; index += 1) {
      eligible.push(
        await seedEditableCanvas({
          suffix: `scale_${String(index).padStart(2, "0")}`,
          taskNumber: 9700 + index,
        }),
      );
    }
    await first.db
      .update(documentBindings)
      .set({ nextPullAt: dueAt, pullLeaseToken: null, pullLeaseExpiresAt: null })
      .where(
        inArray(
          documentBindings.id,
          eligible.map((row) => row.binding.id),
        ),
      );

    const hidden = await seedEditableCanvas({ suffix: "scale_hidden", taskNumber: 9740 });
    await first.db
      .update(accountIntegrations)
      .set({ accessMode: "selected_projects" })
      .where(eq(accountIntegrations.id, hidden.integration.integration.id));
    await first.db
      .delete(accountIntegrationProjects)
      .where(
        eq(accountIntegrationProjects.accountIntegrationId, hidden.integration.integration.id),
      );
    const revoked = await seedEditableCanvas({ suffix: "scale_revoked", taskNumber: 9741 });
    await first.db
      .update(accountIntegrations)
      .set({ disabledAt: at, disabledReason: "revoked" })
      .where(eq(accountIntegrations.id, revoked.integration.integration.id));
    const deleted = await seedEditableCanvas({ suffix: "scale_deleted", taskNumber: 9742 });
    await first.db
      .update(documentBindings)
      .set({ state: "removed", removedAt: at })
      .where(eq(documentBindings.id, deleted.binding.id));
    const busy = await seedEditableCanvas({ suffix: "scale_busy", taskNumber: 9743 });
    await first.db
      .update(documentBindings)
      .set({ pullLeaseToken: "other-sweeper", pullLeaseExpiresAt: new Date(at.getTime() + 60_000) })
      .where(eq(documentBindings.id, busy.binding.id));
    const notDue = await seedEditableCanvas({ suffix: "scale_not_due", taskNumber: 9744 });
    await first.db
      .update(documentBindings)
      .set({ nextPullAt: new Date(at.getTime() + 60_000) })
      .where(eq(documentBindings.id, notDue.binding.id));
    await first.db
      .update(documentBindings)
      .set({ nextPullAt: new Date(at.getTime() - 120_000) })
      .where(
        inArray(documentBindings.id, [
          hidden.binding.id,
          revoked.binding.id,
          deleted.binding.id,
          busy.binding.id,
        ]),
      );

    const reads = new Map(
      eligible.map((row) => [row.entity.externalId, unchangedRead(row)] as const),
    );
    queries.length = 0;
    const allEntered = barrier();
    const release = barrier();
    let entered = 0;
    const firstBatch = runCanvasPullLane(measured.db, at, {
      readDocument: async (input) => {
        entered += 1;
        if (entered === EDITABLE_CANVAS_PULL_BATCH_SIZE) allEntered.release();
        await release.wait;
        const read = reads.get(input.entity.externalId);
        if (!read) throw new Error("ineligible Canvas reached the provider");
        return read(input);
      },
    });
    try {
      // Serialized reads never release the barrier; the test timeout is the bound.
      await Promise.race([
        allEntered.wait,
        firstBatch.then(() => {
          throw new Error("Canvas pull finished before every read entered");
        }),
      ]);
    } finally {
      release.release();
    }
    await expect(firstBatch).resolves.toEqual({ processed: EDITABLE_CANVAS_PULL_BATCH_SIZE });
    expect(countOrchestrationQueries()).toEqual({ claims: 1, leaseUpdates: 1 });
    expect(entered).toBe(EDITABLE_CANVAS_PULL_BATCH_SIZE);

    queries.length = 0;
    await expect(
      runCanvasPullLane(measured.db, at, {
        readDocument: (input) => {
          entered += 1;
          const read = reads.get(input.entity.externalId);
          if (!read) throw new Error("ineligible Canvas reached the provider");
          return Promise.resolve(read(input));
        },
      }),
    ).resolves.toEqual({ processed: 32 - EDITABLE_CANVAS_PULL_BATCH_SIZE });
    expect(countOrchestrationQueries()).toEqual({ claims: 1, leaseUpdates: 1 });
    expect(entered).toBe(32);

    for (let offset = 0; offset < 1_000; offset += 200) {
      const indexes = Array.from({ length: 200 }, (_, index) => offset + index);
      await insertDocumentFixtures(
        first.db,
        indexes.map((index) => ({
          id: `document_scale_future_${String(index)}`,
          projectId: firstRow.scaffold.projectId,
          placement: "library" as const,
          taskId: null,
          sourceTaskId: null,
          currentRevisionId: `revision_scale_future_${String(index)}`,
          seq: 10_000 + index,
          title: `Future Canvas ${String(index)}`,
          body: "",
        })),
      );
      await first.db.insert(integrationEntities).values(
        indexes.map((index) => ({
          id: `entity_scale_future_${String(index)}`,
          accountId: firstRow.scaffold.accountId,
          providerScopeId: firstRow.integration.providerScopeId,
          accountIntegrationId: firstRow.integration.integration.id,
          entityKind: "document",
          externalId: `F_SCALE_FUTURE_${String(index)}`,
        })),
      );
      await first.db.insert(documentBindings).values(
        indexes.map((index) => ({
          id: `binding_scale_future_${String(index)}`,
          accountId: firstRow.scaffold.accountId,
          projectId: firstRow.scaffold.projectId,
          documentId: `document_scale_future_${String(index)}`,
          accountIntegrationId: firstRow.integration.integration.id,
          providerScopeId: firstRow.integration.providerScopeId,
          integrationEntityId: `entity_scale_future_${String(index)}`,
          projectIntegrationId: firstRow.integration.binding.id,
          creationProvenance: "scale_query_plan",
          projectBindingRevision: firstRow.integration.binding.bindingRevision,
          lifecycleRevision: firstRow.integration.integration.lifecycleRevision,
          nextPullAt: new Date(at.getTime() + 86_400_000),
        })),
      );
    }
    await first.query("ANALYZE document_bindings");
    const candidateSql = editableCanvasPullCandidatesQuery(first.db, at).toSQL();
    const plan = await first.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT TEXT) ${candidateSql.sql}`,
      candidateSql.params as never[],
    );
    const planText = plan.map((row) => row["QUERY PLAN"]).join("\n");
    expect(planText).toContain("document_bindings_pull_due_idx");
    console.info(
      "editable Canvas scale: 1 and 32 documents each used one claim and one bulk lease update; batches=20+12",
    );
    console.info(
      planText
        .split("\n")
        .filter((line) => line.includes("document_bindings_pull_due_idx"))
        .join("\n"),
    );
  }, 300_000);

  it("recovers conversion after a grant boundary crash and imports the intervening Slack edit", async () => {
    const fixture = await seedMirrorDocument();
    const remote = mirrorRemote();
    let crashArmed = true;
    remote.setAccessSetHook(() => {
      if (!crashArmed) return Promise.resolve();
      crashArmed = false;
      remote.editBody("Before provider boundary", "Edited while the grant result was uncertain.");
      return Promise.reject(new Error("simulated grant boundary crash"));
    });
    await runMirrorPasses(first.db, remote, 16);

    const [document] = await first.db
      .select({ body: documents.body })
      .from(documents)
      .where(eq(documents.id, fixture.document.id));
    expect(document?.body).toContain("## Goal\n\nEdited while the grant result was uncertain.");
    expect(document?.body).not.toContain("Before provider boundary.");
    expect((await readCanvasMirror(first.db, fixture.document.id)).mirror).toMatchObject({
      status: "active",
      conversionPhase: "editable",
    });
  }, 180_000);

  it("keeps the provider binding and Canvas when the document is promoted", async () => {
    const fixture = await seedMirrorDocument();
    const remote = mirrorRemote();
    await runMirrorPasses(first.db, remote);
    const [before] = await first.db
      .select()
      .from(documentBindings)
      .where(
        and(
          eq(documentBindings.documentId, fixture.document.id),
          eq(documentBindings.state, "live"),
        ),
      );
    if (!before?.integrationEntityId) throw new Error("missing promotion binding entity");
    const [current] = await first.db
      .select({ version: documents.version })
      .from(documents)
      .where(eq(documents.id, fixture.document.id));
    if (!current || current.version === null) throw new Error("missing live promotion document");
    await promoteDocumentAsHuman(
      first.db,
      { projectId: fixture.scaffold.projectId, userId: fixture.scaffold.userId },
      {
        documentId: fixture.document.id,
        version: current.version,
        rationale: "Promote while the Canvas cleanup worker is asynchronous.",
      },
    );
    remote.client.calls.splice(0);
    await runMirrorPasses(first.db, remote);

    const [retained] = await first.db
      .select({ state: documentBindings.state })
      .from(documentBindings)
      .where(eq(documentBindings.id, before.id));
    expect(retained?.state).toBe("live");
    const [retainedEntity] = await first.db
      .select({ availability: integrationEntities.availability })
      .from(integrationEntities)
      .where(eq(integrationEntities.id, before.integrationEntityId));
    expect(retainedEntity?.availability).toBe("available");
    expect(remote.client.calls.map((call) => call.method)).not.toContain("canvases.delete");
    expect((await readCanvasMirror(first.db, fixture.document.id)).mirror).toMatchObject({
      bindingId: before.id,
      status: "active",
    });
  }, 180_000);

  it("retires the old binding before reprovisioning after an integration reinstall", async () => {
    const fixture = await seedMirrorDocument();
    const remote = mirrorRemote();
    await runMirrorPasses(first.db, remote);
    const [before] = await first.db
      .select()
      .from(documentBindings)
      .where(
        and(
          eq(documentBindings.documentId, fixture.document.id),
          eq(documentBindings.state, "live"),
        ),
      );
    if (!before) throw new Error("missing rotation binding");
    await first.db
      .update(accountIntegrations)
      .set({ disabledAt: new Date(), disabledReason: "uninstalled" })
      .where(eq(accountIntegrations.id, fixture.integration.integration.id));
    await requestCanvasSync(first.db, [
      { projectId: fixture.scaffold.projectId, documentId: fixture.document.id, access: false },
    ]);
    await requestCanvasSyncForAccountIntegration(first.db, fixture.integration.integration.id);
    remote.client.calls.splice(0);
    await runMirrorPasses(first.db, remote, 3);
    expect(remote.client.calls).toEqual([]);
    const parked = await readCanvasMirror(first.db, fixture.document.id);
    expect(parked.mirror?.status).toBe("cleanup_unavailable");
    await first.db
      .update(accountIntegrations)
      .set({ disabledAt: null, disabledReason: null })
      .where(eq(accountIntegrations.id, fixture.integration.integration.id));
    await requestCanvasSyncForAccountIntegration(first.db, fixture.integration.integration.id);
    await runMirrorPasses(first.db, remote, 30);
    const bindings = await first.db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.documentId, fixture.document.id));
    expect(bindings.map((b) => [b.id, b.state])).toEqual([[before.id, "live"]]);
    const methods = remote.client.calls.map((call) => call.method);
    expect(methods).not.toContain("canvases.delete");
    expect(methods).not.toContain("canvases.create");
    expect((await readCanvasMirror(first.db, fixture.document.id)).mirror?.status).toBe("active");
  }, 180_000);

  it("rebinds a replacement Canvas after definitive provider deletion", async () => {
    const fixture = await seedMirrorDocument();
    const remote = mirrorRemote();
    await runMirrorPasses(first.db, remote);
    const [before] = await first.db
      .select()
      .from(documentBindings)
      .where(
        and(
          eq(documentBindings.documentId, fixture.document.id),
          eq(documentBindings.state, "live"),
        ),
      );
    if (!before) throw new Error("missing deleted Canvas binding");
    remote.setReadError("canvas_deleted");
    await requestCanvasSync(first.db, [
      { projectId: fixture.scaffold.projectId, documentId: fixture.document.id, access: false },
    ]);
    await runMirrorPasses(first.db, remote, 20);

    const bindings = await first.db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.documentId, fixture.document.id));
    expect(bindings.find((binding) => binding.id === before.id)?.state).toBe("removed");
    const replacement = bindings.find((binding) => binding.state === "live");
    const workEvidence = await first.query(
      "SELECT binding_id,work_kind,next_attempt_at,lease_token,failure_count,last_error_code FROM document_binding_work",
    );
    const canvasEvidence = await first.query(
      "SELECT binding_id,generation,mirror_status,conversion_phase FROM slack_canvas_binding_state",
    );
    expect(
      replacement,
      JSON.stringify({ bindings, work: workEvidence, state: canvasEvidence }),
    ).toBeDefined();
    expect(replacement?.integrationEntityId).not.toBe(before.integrationEntityId);
    expect((await readCanvasMirror(first.db, fixture.document.id)).mirror).toMatchObject({
      bindingId: replacement?.id,
      conversionPhase: "editable",
    });
  }, 180_000);

  it("returns a typed conflict instead of rebuilding over an unaddressable lossy block", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const metadata = row.observation.providerMetadata;
    if (!metadata) throw new Error("missing unsafe rebuild fixture");
    // The Safety body sits in a container whose id never resolved: the only
    // way to rewrite it is a whole-document replace, and a read-back with
    // losses cannot vouch for what such a replace would erase.
    await first.db
      .update(documentObservations)
      .set({
        providerMetadata: {
          ...metadata,
          blocks: metadata.blocks.map((block) =>
            block.markdown === "Keep the human edit."
              ? { ...block, id: "", tag: "blockquote" }
              : block,
          ),
          unresolvedContainers: true,
          losses: [{ kind: "unresolved_container", blockId: null }],
        },
      })
      .where(eq(documentObservations.id, row.observation.id));

    const outcome = await mutateEditableSlackCanvas(
      first.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        baseRevisionId: row.document.currentRevisionId,
        baseObservationId: row.observation.id,
        commandId: "canvas-unsafe-rebuild-command",
        proposed: {
          title: row.document.title,
          body: body.replace("Keep the human edit.", "Do not rebuild this."),
        },
        actor: { kind: "user", userId: row.scaffold.userId },
      },
      { readDocument: remote.read, mutateDocument: remote.mutate },
    );
    expect(outcome).toMatchObject({ kind: "conflict" });
    if (outcome.kind !== "conflict") throw new Error("unsafe rebuild was not refused");
    // The whole body as one hunk: the base lines 0-7 are everything the
    // refused replace would have rewritten.
    const [hunk] = outcome.conflicts;
    expect(outcome.conflicts).toHaveLength(1);
    expect(hunk).toMatchObject({ kind: "body", baseStart: 0, baseEnd: 7 });
    if (hunk?.kind !== "body") throw new Error("unsafe rebuild did not report a body hunk");
    expect(hunk.proposal).toContain("Do not rebuild this.");
    expect(hunk.latest).toBe(body);
    expect(remote.mutationCount).toBe(0);
  }, 180_000);

  it("supersedes a definitively rejected provider step instead of poisoning replay", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const commandId = "canvas-definitive-rejection";
    await expect(
      mutateEditableSlackCanvas(
        first.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          baseRevisionId: row.document.currentRevisionId,
          baseObservationId: row.observation.id,
          commandId,
          proposed: { title: "Rejected title", body },
          actor: { kind: "user", userId: row.scaffold.userId },
        },
        {
          readDocument: remote.read,
          mutateDocument: dispatchFakeSlackAttempt(() =>
            Promise.reject(new SlackApiError("canvases.edit", "invalid_arguments")),
          ),
        },
      ),
    ).rejects.toThrow("invalid_arguments");
    const steps = await first.db
      .select({ state: integrationActionReceiptSteps.state })
      .from(integrationActionReceiptSteps)
      .innerJoin(
        integrationActionReceipts,
        eq(integrationActionReceipts.id, integrationActionReceiptSteps.receiptId),
      )
      .where(eq(integrationActionReceipts.idempotencyKey, commandId));
    expect(steps).toEqual([{ state: "superseded" }]);
  }, 180_000);

  it("revokes source-task agent authority as soon as a Canvas document is promoted", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const [authority] = await first.db
      .select({ cycle: taskStates.cycle, generation: agents.executionGeneration })
      .from(taskStates)
      .innerJoin(agents, eq(agents.id, row.scaffold.coordinator.id))
      .where(eq(taskStates.taskId, row.scaffold.taskId));
    if (!authority) throw new Error("missing promoted agent authority fixture");
    await promoteDocumentAsHuman(
      first.db,
      { projectId: row.scaffold.projectId, userId: row.scaffold.userId },
      {
        documentId: row.document.id,
        version: row.document.version,
        rationale: "Promote before Canvas cleanup completes.",
      },
    );
    const body = row.document.body;
    await expect(
      mutateEditableSlackCanvas(
        first.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          baseRevisionId: row.document.currentRevisionId,
          baseObservationId: row.observation.id,
          commandId: "canvas-promoted-source-agent",
          proposed: { title: "Unauthorized promoted edit", body },
          actor: {
            kind: "agent",
            agentId: row.scaffold.coordinator.id,
            taskId: row.scaffold.taskId,
            taskCycle: authority.cycle,
            executionGeneration: authority.generation,
          },
        },
        { readDocument: remote.read, mutateDocument: remote.mutate },
      ),
    ).rejects.toThrow("provider_mutation_authority_stale");
    expect(remote.mutationCount).toBe(0);
  }, 180_000);

  it("gives three simultaneous exact commands one durable step and one provider dispatch", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const command = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      baseRevisionId: row.document.currentRevisionId,
      baseObservationId: row.observation.id,
      commandId: "canvas-simultaneous-exact-command",
      proposed: { title: "One exact concurrent title", body },
      actor: { kind: "user" as const, userId: row.scaffold.userId },
    };
    const [revisionCountBefore] = await first.db
      .select({ value: count() })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    const [observationCountBefore] = await first.db
      .select({ value: count() })
      .from(documentObservations)
      .where(eq(documentObservations.bindingId, row.binding.id));
    const firstAtAllocation = barrier();
    const secondAtAllocation = barrier();
    const thirdAtAllocation = barrier();
    const releaseAllocation = barrier();
    let receiptId = "";
    const allocationHook =
      (arrived: ReturnType<typeof barrier>) => async (currentReceiptId: string) => {
        receiptId = currentReceiptId;
        arrived.release();
        await releaseAllocation.wait;
      };

    const firstCall = mutateEditableSlackCanvas(first.db, command, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
      beforeStepAllocation: allocationHook(firstAtAllocation),
    });
    await firstAtAllocation.wait;
    const secondCall = mutateEditableSlackCanvas(second.db, command, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
      beforeStepAllocation: allocationHook(secondAtAllocation),
    });
    await secondAtAllocation.wait;
    const thirdCall = mutateEditableSlackCanvas(third.db, command, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
      beforeStepAllocation: allocationHook(thirdAtAllocation),
    });
    await thirdAtAllocation.wait;

    const changedPayload = mutateEditableSlackCanvas(
      fourth.db,
      {
        ...command,
        proposed: { title: "Competing payload", body },
      },
      { readDocument: remote.read, mutateDocument: remote.mutate },
    );
    await expect(changedPayload).rejects.toThrow("provider_receipt_conflict");

    releaseAllocation.release();
    const [firstResult, secondResult, thirdResult] = await Promise.all([
      firstCall,
      secondCall,
      thirdCall,
    ]);
    expect(firstResult).toEqual(secondResult);
    expect(firstResult).toEqual(thirdResult);
    expect(firstResult).toMatchObject({ kind: "saved", appliedSteps: 1 });
    expect(remote.mutationCount).toBe(1);
    const durableSteps = await first.db
      .select()
      .from(integrationActionReceiptSteps)
      .where(eq(integrationActionReceiptSteps.receiptId, receiptId));
    expect(durableSteps).toHaveLength(1);
    expect(durableSteps[0]).toMatchObject({
      sequence: 1,
      state: "confirmed",
    });
    expect(durableSteps[0]?.logicalStepKey).toMatch(/^[a-f0-9]{64}$/);
    expect(durableSteps[0]?.dispatchToken).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    const [revisionCountAfter] = await first.db
      .select({ value: count() })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    const [observationCountAfter] = await first.db
      .select({ value: count() })
      .from(documentObservations)
      .where(eq(documentObservations.bindingId, row.binding.id));
    expect(Number(revisionCountAfter?.value) - Number(revisionCountBefore?.value)).toBe(1);
    expect(Number(observationCountAfter?.value) - Number(observationCountBefore?.value)).toBe(1);
    await expect(
      mutateEditableSlackCanvas(fourth.db, command, {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
      }),
    ).resolves.toEqual(firstResult);
    expect(remote.mutationCount).toBe(1);
  }, 180_000);

  it.each([
    { label: "after expiry", expirySql: "CURRENT_TIMESTAMP - INTERVAL '1 second'", skew: false },
    { label: "at the database-clock boundary", expirySql: "CURRENT_TIMESTAMP", skew: true },
  ])(
    "replaces a ready owner $label without stale dispatch or confirmation",
    async ({ expirySql, skew }) => {
      const row = await seedEditableCanvas();
      const remote = mutableRemote(row);
      const body = row.document.body;
      const command = {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        baseRevisionId: row.document.currentRevisionId,
        baseObservationId: row.observation.id,
        commandId: `canvas-ready-expiry-${skew ? "skew" : "elapsed"}`,
        proposed: { title: "One replacement owner", body },
        actor: { kind: "user" as const, userId: row.scaffold.userId },
      };
      const [revisionCountBefore] = await first.db
        .select({ value: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, row.document.id));
      const [observationCountBefore] = await first.db
        .select({ value: count() })
        .from(documentObservations)
        .where(eq(documentObservations.bindingId, row.binding.id));
      const firstReady = barrier();
      const releaseFirst = barrier();
      const staleClaimLost = barrier();
      const stale = mutateEditableSlackCanvas(first.db, command, {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
        dispatchClaimTtlMs: 25,
        beforeDispatch: async () => {
          firstReady.release();
          await releaseFirst.wait;
        },
        afterDispatchClaimLost: () => {
          staleClaimLost.release();
          return Promise.resolve();
        },
      });
      await firstReady.wait;
      const [receipt] = await second.db
        .select({ id: integrationActionReceipts.id })
        .from(integrationActionReceipts)
        .where(eq(integrationActionReceipts.idempotencyKey, command.commandId));
      if (!receipt) throw new Error("missing ready-expiry receipt");
      const [beforeExpiry] = await second.db
        .select()
        .from(integrationActionReceiptSteps)
        .where(eq(integrationActionReceiptSteps.receiptId, receipt.id));
      if (!beforeExpiry?.dispatchToken) throw new Error("missing stale ready token");
      const staleToken = beforeExpiry.dispatchToken;
      await second.db
        .update(integrationActionReceiptSteps)
        .set({ dispatchClaimExpiresAt: sql.raw(expirySql) })
        .where(eq(integrationActionReceiptSteps.id, beforeExpiry.id));
      if (skew) vi.spyOn(Date, "now").mockReturnValue(new Date("2000-01-01T00:00:00Z").getTime());
      releaseFirst.release();
      await staleClaimLost.wait;
      expect(remote.mutationCount).toBe(0);
      expect(
        await env.readCommitted<{
          state: string;
          dispatch_token: string | null;
          confirmed_at: Date | null;
        }>(`
          SELECT state, dispatch_token, confirmed_at
          FROM integration_action_receipt_steps
          WHERE id = '${beforeExpiry.id}'
        `),
      ).toEqual([{ state: "ready", dispatch_token: staleToken, confirmed_at: null }]);

      const winner = mutateEditableSlackCanvas(second.db, command, {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
      });
      const [staleResult, winnerResult] = await Promise.all([stale, winner]);
      expect(staleResult).toEqual(winnerResult);
      expect(winnerResult).toMatchObject({ kind: "saved", appliedSteps: 1 });
      if (winnerResult.kind !== "saved") throw new Error("replacement owner did not save");
      expect(remote.mutationCount).toBe(1);
      const durableSteps = await first.db
        .select()
        .from(integrationActionReceiptSteps)
        .where(eq(integrationActionReceiptSteps.receiptId, receipt.id));
      expect(durableSteps).toHaveLength(1);
      expect(durableSteps[0]).toMatchObject({ state: "confirmed" });
      expect(durableSteps[0]?.dispatchToken).not.toBe(staleToken);
      expect(durableSteps[0]?.readBackObservationId).toBe(winnerResult.observationId);
      const [revisionCountAfter] = await first.db
        .select({ value: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, row.document.id));
      const [observationCountAfter] = await first.db
        .select({ value: count() })
        .from(documentObservations)
        .where(eq(documentObservations.bindingId, row.binding.id));
      expect(Number(revisionCountAfter?.value) - Number(revisionCountBefore?.value)).toBe(1);
      expect(Number(observationCountAfter?.value) - Number(observationCountBefore?.value)).toBe(1);
    },
    180_000,
  );

  it.each([
    {
      label: "already expired before confirmation",
      commandId: "canvas-confirm-expired",
      expiry: sql`CURRENT_TIMESTAMP - INTERVAL '1 second'`,
      skew: null,
    },
    {
      label: "expired at the database-clock boundary",
      commandId: "canvas-confirm-boundary",
      expiry: sql`CURRENT_TIMESTAMP`,
      skew: null,
    },
    {
      label: "expired despite a slow process clock",
      commandId: "canvas-confirm-clock-skew",
      expiry: sql`CURRENT_TIMESTAMP - INTERVAL '1 second'`,
      skew: new Date("2000-01-01T00:00:00Z").getTime(),
    },
  ])(
    "reclaims a reconciliation step $label",
    async ({ commandId, expiry, skew }) => {
      const row = await seedEditableCanvas();
      const remote = mutableRemote(row);
      const body = row.document.body;
      const command = {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        baseRevisionId: row.document.currentRevisionId,
        baseObservationId: row.observation.id,
        commandId,
        proposed: { title: `Confirmed ${commandId}`, body },
        actor: { kind: "user" as const, userId: row.scaffold.userId },
      };
      const [revisionCountBefore] = await first.db
        .select({ value: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, row.document.id));
      const [observationCountBefore] = await first.db
        .select({ value: count() })
        .from(documentObservations)
        .where(eq(documentObservations.bindingId, row.binding.id));
      let staleToken = "";
      let expiredOnce = false;
      let winningExpiryBeforeConfirmation: Date | null = null;
      const saved = await mutateEditableSlackCanvas(first.db, command, {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
        dispatchClaimTtlMs: 5_000,
        afterUncertainReadBack: async () => {
          if (expiredOnce) {
            const current = await commandStep(commandId);
            winningExpiryBeforeConfirmation = current.step.dispatchClaimExpiresAt;
            return;
          }
          expiredOnce = true;
          const current = await commandStep(commandId);
          staleToken = current.step.dispatchToken ?? "";
          await second.db
            .update(integrationActionReceiptSteps)
            .set({ dispatchClaimExpiresAt: expiry })
            .where(eq(integrationActionReceiptSteps.id, current.step.id));
          if (skew !== null) vi.spyOn(Date, "now").mockReturnValue(skew);
        },
      });
      expect(saved).toMatchObject({ kind: "saved", appliedSteps: 1 });
      expect(remote.mutationCount).toBe(1);
      const terminal = await commandStep(commandId);
      expect(terminal.step).toMatchObject({ state: "confirmed" });
      expect(terminal.step.dispatchToken).not.toBe(staleToken);
      expect(winningExpiryBeforeConfirmation).not.toBeNull();
      expect(terminal.step.dispatchClaimExpiresAt).toEqual(winningExpiryBeforeConfirmation);
      if (saved.kind !== "saved") throw new Error("reconciliation did not save");
      expect(terminal.step.readBackObservationId).toBe(saved.observationId);
      const [revisionCountAfter] = await first.db
        .select({ value: count() })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, row.document.id));
      const [observationCountAfter] = await first.db
        .select({ value: count() })
        .from(documentObservations)
        .where(eq(documentObservations.bindingId, row.binding.id));
      expect(Number(revisionCountAfter?.value) - Number(revisionCountBefore?.value)).toBe(1);
      expect(Number(observationCountAfter?.value) - Number(observationCountBefore?.value)).toBe(1);
      await expect(
        mutateEditableSlackCanvas(second.db, command, {
          readDocument: remote.read,
          mutateDocument: remote.mutate,
        }),
      ).resolves.toEqual(saved);
      expect(remote.mutationCount).toBe(1);
    },
    180_000,
  );

  it("reclaims when the dispatch claim expires while provider read-back is paused", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const commandId = "canvas-confirm-readback-expiry";
    const command = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      baseRevisionId: row.document.currentRevisionId,
      baseObservationId: row.observation.id,
      commandId,
      proposed: { title: "Read-back expiry winner", body },
      actor: { kind: "user" as const, userId: row.scaffold.userId },
    };
    const [revisionCountBefore] = await first.db
      .select({ value: count() })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    const [observationCountBefore] = await first.db
      .select({ value: count() })
      .from(documentObservations)
      .where(eq(documentObservations.bindingId, row.binding.id));
    const readBackPaused = barrier();
    const releaseReadBack = barrier();
    let pauseOnce = true;
    const savedPromise = mutateEditableSlackCanvas(first.db, command, {
      readDocument: async (input) => {
        if (remote.mutationCount === 1 && pauseOnce) {
          pauseOnce = false;
          readBackPaused.release();
          await releaseReadBack.wait;
        }
        return remote.read(input);
      },
      mutateDocument: remote.mutate,
      dispatchClaimTtlMs: 5_000,
    });
    await readBackPaused.wait;
    const stale = await commandStep(commandId);
    const staleToken = stale.step.dispatchToken;
    await second.db
      .update(integrationActionReceiptSteps)
      .set({ dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP - INTERVAL '1 second'` })
      .where(eq(integrationActionReceiptSteps.id, stale.step.id));
    releaseReadBack.release();
    const saved = await savedPromise;
    expect(saved).toMatchObject({ kind: "saved", appliedSteps: 1 });
    expect(remote.mutationCount).toBe(1);
    const terminal = await commandStep(commandId);
    expect(terminal.step).toMatchObject({ state: "confirmed" });
    expect(terminal.step.dispatchToken).not.toBe(staleToken);
    const [revisionCountAfter] = await first.db
      .select({ value: count() })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    const [observationCountAfter] = await first.db
      .select({ value: count() })
      .from(documentObservations)
      .where(eq(documentObservations.bindingId, row.binding.id));
    expect(Number(revisionCountAfter?.value) - Number(revisionCountBefore?.value)).toBe(1);
    expect(Number(observationCountAfter?.value) - Number(observationCountBefore?.value)).toBe(1);
    await expect(
      mutateEditableSlackCanvas(second.db, command, {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
      }),
    ).resolves.toEqual(saved);
    expect(remote.mutationCount).toBe(1);
    const [receipt] = await first.db
      .select({ id: integrationActionReceipts.id, taskId: integrationActionReceipts.taskId })
      .from(integrationActionReceipts)
      .where(eq(integrationActionReceipts.idempotencyKey, command.commandId));
    if (!receipt) throw new Error("response-loss receipt missing");
    // A user-authored mutation has no acting task. Result items and the
    // "newer confirmed provider action" reason only read a task's own
    // receipts, so no Result can freeze this receipt and it arms no intent.
    expect(receipt.taskId).toBeNull();
    expect(
      await first.db
        .select({ receiptId: resultInputInvalidationIntents.receiptId })
        .from(resultInputInvalidationIntents)
        .where(eq(resultInputInvalidationIntents.receiptId, receipt.id)),
    ).toEqual([]);
    // Results that froze this Canvas are reached through the saved revision
    // and the advanced observation pointer instead.
    const documentIntents = await first.db
      .select({
        source: resultInputInvalidationIntents.source,
        revisionId: resultInputInvalidationIntents.revisionId,
        observationId: resultInputInvalidationIntents.observationId,
      })
      .from(resultInputInvalidationIntents)
      .where(eq(resultInputInvalidationIntents.documentId, row.document.id));
    if (saved.kind !== "saved") throw new Error("response-loss mutation did not save");
    expect(documentIntents.sort((a, b) => a.source.localeCompare(b.source))).toEqual([
      { source: "document_revision", revisionId: saved.revisionId, observationId: null },
      { source: "provider_observation", revisionId: null, observationId: saved.observationId },
    ]);
  }, 180_000);

  describe("an ordinary pull during a write's read-back window", () => {
    type CanvasRow = Awaited<ReturnType<typeof seedEditableCanvas>>;

    async function revisionRationales(documentId: string) {
      const rows = await first.db
        .select({ rationale: documentRevisions.rationale })
        .from(documentRevisions)
        .where(eq(documentRevisions.documentId, documentId))
        .orderBy(documentRevisions.version);
      return rows.map((row) => row.rationale);
    }

    async function pullLeaseToken(row: CanvasRow) {
      const [binding] = await second.db
        .select({ pullLeaseToken: documentBindings.pullLeaseToken })
        .from(documentBindings)
        .where(eq(documentBindings.id, row.binding.id));
      return binding?.pullLeaseToken;
    }

    function saveCommand(row: CanvasRow, commandId: string) {
      return {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        baseRevisionId: row.document.currentRevisionId,
        baseObservationId: row.observation.id,
        commandId,
        proposed: { title: `Saved by ${commandId}`, body: row.document.body },
        rationale: `Rationale of ${commandId}`,
        actor: { kind: "user" as const, userId: row.scaffold.userId },
      };
    }

    function ordinaryPull(
      row: CanvasRow,
      readDocument: NonNullable<Parameters<typeof pullEditableSlackCanvas>[2]>["readDocument"],
    ) {
      return pullEditableSlackCanvas(
        second.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          actor: { kind: "user", userId: row.scaffold.userId },
          force: true,
        },
        { readDocument },
      );
    }

    /** The save parks after Slack applied its write, before its own read-back. */
    function parkedSave(row: CanvasRow, commandId: string) {
      const remote = mutableRemote(row);
      const command = saveCommand(row, commandId);
      const wrote = barrier();
      const resume = barrier();
      const saved = mutateEditableSlackCanvas(first.db, command, {
        readDocument: remote.read,
        mutateDocument: async (input, attempt) => {
          const written = await remote.mutate(input, attempt);
          wrote.release();
          await resume.wait;
          return written;
        },
      });
      void Promise.allSettled([saved]);
      return { remote, command, wrote, resume, saved };
    }

    it("returns busy at claim time without reading Slack", async () => {
      const row = await seedEditableCanvas();
      const save = parkedSave(row, "canvas-claim-time-busy");
      await save.wrote.wait;
      expect((await commandStep(save.command.commandId)).step.state).toBe("dispatch_unknown");
      let pullReads = 0;
      await expect(
        ordinaryPull(row, (input) => {
          pullReads += 1;
          return Promise.resolve(save.remote.read(input));
        }),
      ).resolves.toEqual({ kind: "busy" });
      expect(pullReads).toBe(0);
      expect(await pullLeaseToken(row)).toBeNull();
      save.resume.release();
      await expect(save.saved).resolves.toMatchObject({ kind: "saved", appliedSteps: 1 });
      expect((await revisionRationales(row.document.id)).at(-1)).toBe(save.command.rationale);
    }, 180_000);

    it("returns busy after a download that raced the write's dispatch", async () => {
      const row = await seedEditableCanvas();
      const remote = mutableRemote(row);
      const command = saveCommand(row, "canvas-post-download-busy");
      const saveAtDispatch = barrier();
      const releaseDispatch = barrier();
      const wrote = barrier();
      const pullSettled = barrier();
      const pullReading = barrier();
      const saved = mutateEditableSlackCanvas(first.db, command, {
        readDocument: remote.read,
        beforeDispatch: async () => {
          saveAtDispatch.release();
          await releaseDispatch.wait;
        },
        mutateDocument: async (input, attempt) => {
          const written = await remote.mutate(input, attempt);
          wrote.release();
          await pullSettled.wait;
          return written;
        },
      });
      void Promise.allSettled([saved]);
      await saveAtDispatch.wait;
      // The step is still ready, so the pull takes the lease and starts its
      // download; the download returns what Slack holds after the write.
      const pulled = ordinaryPull(row, async (input) => {
        pullReading.release();
        await wrote.wait;
        return remote.read(input);
      });
      void Promise.allSettled([pulled]);
      await pullReading.wait;
      releaseDispatch.release();
      await expect(pulled).resolves.toEqual({ kind: "busy" });
      expect(await pullLeaseToken(row)).toBeNull();
      pullSettled.release();
      await expect(saved).resolves.toMatchObject({ kind: "saved", appliedSteps: 1 });
      expect(remote.mutationCount).toBe(1);
      const rationales = await revisionRationales(row.document.id);
      expect(rationales).not.toContain("Import Slack Canvas read-back");
      expect(rationales.at(-1)).toBe(command.rationale);
    }, 180_000);

    it("imports when the write's dispatch claim has expired", async () => {
      const row = await seedEditableCanvas();
      const save = parkedSave(row, "canvas-expired-claim-pull");
      await save.wrote.wait;
      const stale = await commandStep(save.command.commandId);
      await second.db
        .update(integrationActionReceiptSteps)
        .set({ dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP - INTERVAL '1 second'` })
        .where(eq(integrationActionReceiptSteps.id, stale.step.id));
      await expect(
        ordinaryPull(row, (input) => Promise.resolve(save.remote.read(input))),
      ).resolves.toMatchObject({ kind: "content_changed" });
      save.resume.release();
      await expect(save.saved).resolves.toMatchObject({ kind: "saved" });
      expect(save.remote.mutationCount).toBe(1);
    }, 180_000);
  });

  it("lets the replacement reconciliation owner confirm before the stale owner resumes", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const commandId = "canvas-confirm-replacement-owner";
    const command = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      baseRevisionId: row.document.currentRevisionId,
      baseObservationId: row.observation.id,
      commandId,
      proposed: { title: "Replacement reconciliation owner", body },
      actor: { kind: "user" as const, userId: row.scaffold.userId },
    };
    const [revisionCountBefore] = await first.db
      .select({ value: count() })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    const [observationCountBefore] = await first.db
      .select({ value: count() })
      .from(documentObservations)
      .where(eq(documentObservations.bindingId, row.binding.id));
    const staleAtConfirmation = barrier();
    const releaseStale = barrier();
    let pauseOnce = true;
    const staleOwner = mutateEditableSlackCanvas(first.db, command, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
      dispatchClaimTtlMs: 5_000,
      afterUncertainReadBack: async () => {
        if (!pauseOnce) return;
        pauseOnce = false;
        staleAtConfirmation.release();
        await releaseStale.wait;
      },
    });
    await staleAtConfirmation.wait;
    const stale = await commandStep(commandId);
    const staleToken = stale.step.dispatchToken;
    await second.db
      .update(integrationActionReceiptSteps)
      .set({ dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP - INTERVAL '1 second'` })
      .where(eq(integrationActionReceiptSteps.id, stale.step.id));
    const winnerResult = await mutateEditableSlackCanvas(second.db, command, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
      dispatchClaimTtlMs: 5_000,
    });
    const winnerStep = await commandStep(commandId);
    const winnerExpiry = winnerStep.step.dispatchClaimExpiresAt;
    releaseStale.release();
    const staleResult = await staleOwner;
    expect(staleResult).toEqual(winnerResult);
    expect(winnerResult).toMatchObject({ kind: "saved", appliedSteps: 1 });
    expect(remote.mutationCount).toBe(1);
    const terminal = await commandStep(commandId);
    expect(terminal.step).toMatchObject({ state: "confirmed" });
    expect(terminal.step.dispatchToken).not.toBe(staleToken);
    expect(terminal.step.dispatchClaimExpiresAt).toEqual(winnerExpiry);
    const [revisionCountAfter] = await first.db
      .select({ value: count() })
      .from(documentRevisions)
      .where(eq(documentRevisions.documentId, row.document.id));
    const [observationCountAfter] = await first.db
      .select({ value: count() })
      .from(documentObservations)
      .where(eq(documentObservations.bindingId, row.binding.id));
    expect(Number(revisionCountAfter?.value) - Number(revisionCountBefore?.value)).toBe(1);
    expect(Number(observationCountAfter?.value) - Number(observationCountBefore?.value)).toBe(1);
    await expect(
      mutateEditableSlackCanvas(third.db, command, {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
      }),
    ).resolves.toEqual(winnerResult);
    expect(remote.mutationCount).toBe(1);
  }, 180_000);

  it("requires a fresh database-clock claim before a stale owner supersedes", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const commandId = "canvas-stale-supersession";
    const command = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      baseRevisionId: row.document.currentRevisionId,
      baseObservationId: row.observation.id,
      commandId,
      proposed: { title: "Definitive rejection", body },
      actor: { kind: "user" as const, userId: row.scaffold.userId },
    };
    let providerCalls = 0;
    let staleToken: string | null = null;
    await expect(
      mutateEditableSlackCanvas(first.db, command, {
        readDocument: remote.read,
        dispatchClaimTtlMs: 5_000,
        mutateDocument: dispatchFakeSlackAttempt(async () => {
          providerCalls += 1;
          const stale = await commandStep(commandId);
          staleToken = stale.step.dispatchToken;
          await second.db
            .update(integrationActionReceiptSteps)
            .set({ dispatchClaimExpiresAt: sql`CURRENT_TIMESTAMP - INTERVAL '1 second'` })
            .where(eq(integrationActionReceiptSteps.id, stale.step.id));
          throw new SlackApiError("canvases.edit", "invalid_arguments");
        }),
      }),
    ).rejects.toMatchObject({ code: "invalid_arguments" });
    expect(providerCalls).toBe(1);
    expect(remote.mutationCount).toBe(0);
    const terminal = await commandStep(commandId);
    expect(terminal.step).toMatchObject({ state: "superseded" });
    expect(terminal.step.dispatchToken).not.toBe(staleToken);
    expect(terminal.step.readBackObservationId).toBeNull();
  }, 180_000);

  it("uses targeted steps for an interior insert and a block-run reorder", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    // Safety moves above Goal, and a new heading with a fence lands between
    // them. The heading is deeper than Slack stores and the fence carries an
    // info string Slack drops, so the stored body is the canvas's spelling.
    const proposed = [
      "## Safety",
      "Keep the human edit.",
      "###### Interior",
      "```ts\nconst inserted = true;\n```",
      "## Goal",
      "Ship safely.",
    ].join("\n\n");
    const commandId = "canvas-targeted-reorder-command";
    const saved = await mutateEditableSlackCanvas(
      first.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        baseRevisionId: row.document.currentRevisionId,
        baseObservationId: row.observation.id,
        commandId,
        proposed: { title: row.document.title, body: proposed },
        actor: { kind: "user", userId: row.scaffold.userId },
      },
      {
        readDocument: remote.read,
        mutateDocument: (input) =>
          remote.mutate({
            ...input,
            mutation: JSON.parse(
              JSON.stringify({ change: slackCanvasMutationChange(input.mutation) }),
            ) as JsonValue,
          }),
      },
    );
    // Two blocks leave one end and a run of four arrives at the other: one
    // delete per removed block, one insert for the added run, never a rebuild.
    expect(saved).toMatchObject({ kind: "saved", appliedSteps: 3 });
    expect(remote.mutationCount).toBe(3);
    const [stored] = await first.db
      .select({ body: documents.body })
      .from(documents)
      .where(eq(documents.id, row.document.id));
    expect(stored?.body).toBe(
      [
        "## Safety",
        "Keep the human edit.",
        "### Interior",
        "```\nconst inserted = true;\n```",
        "## Goal",
        "Ship safely.",
      ].join("\n\n"),
    );

    const [receipt] = await first.db
      .select({ id: integrationActionReceipts.id })
      .from(integrationActionReceipts)
      .where(eq(integrationActionReceipts.idempotencyKey, commandId));
    if (!receipt) throw new Error("missing reorder receipt");
    const durableSteps = await first.db
      .select()
      .from(integrationActionReceiptSteps)
      .where(eq(integrationActionReceiptSteps.receiptId, receipt.id))
      .orderBy(integrationActionReceiptSteps.sequence);
    const actions = durableSteps.map((step) =>
      isJsonObject(step.logicalIntent) ? step.logicalIntent.action : null,
    );
    expect(actions).not.toContain("rebuild");
    expect([...actions].sort()).toEqual(["delete", "delete", "insert"]);
    expect(durableSteps.every((step) => step.logicalRegionKind === "body")).toBe(true);
    expect(new Set(durableSteps.map((step) => step.logicalRegionId)).size).toBe(3);
    expect(new Set(durableSteps.map((step) => step.logicalStepKey)).size).toBe(3);
    expect(new Set(durableSteps.map((step) => step.dispatchToken)).size).toBe(3);
    expect(durableSteps.every((step) => step.state === "confirmed")).toBe(true);
  }, 180_000);

  it("does not dispatch a step again after a crash at the durable dispatch boundary", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const command = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      baseRevisionId: row.document.currentRevisionId,
      baseObservationId: row.observation.id,
      commandId: "canvas-dispatch-boundary-crash",
      proposed: { title: "Dispatch boundary title", body },
      actor: { kind: "user" as const, userId: row.scaffold.userId },
    };
    await expect(
      mutateEditableSlackCanvas(first.db, command, {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
        afterDispatch: () => Promise.reject(new Error("simulated process crash")),
      }),
    ).rejects.toThrow("simulated process crash");
    expect(remote.mutationCount).toBe(0);
    await expireCommandStep(command.commandId);

    await expect(
      mutateEditableSlackCanvas(first.db, command, {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
      }),
    ).resolves.toMatchObject({ kind: "ambiguous_conflict", appliedSteps: 0 });
    expect(remote.mutationCount).toBe(0);
  }, 180_000);

  it("reconciles an applied provider response loss without a second dispatch", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const command = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      baseRevisionId: row.document.currentRevisionId,
      baseObservationId: row.observation.id,
      commandId: "canvas-provider-response-loss",
      proposed: { title: "Applied despite response loss", body },
      actor: { kind: "user" as const, userId: row.scaffold.userId },
    };
    let loseResponse = true;
    const mutateWithResponseLoss: typeof remote.mutate = async (mutation, attempt) => {
      let result: Awaited<ReturnType<typeof remote.mutate>> | undefined;
      await dispatchFakeSlackAttempt(async () => {
        result = await remote.mutate(mutation);
        if (loseResponse) {
          loseResponse = false;
          throw new SlackApiError("canvases.edit", "timeout");
        }
      })(mutation, attempt);
      if (!result) throw new Error("missing mutation response");
      return result;
    };
    const saved = await mutateEditableSlackCanvas(first.db, command, {
      readDocument: remote.read,
      mutateDocument: mutateWithResponseLoss,
    });
    expect(saved).toMatchObject({ kind: "saved", appliedSteps: 1 });
    expect(remote.mutationCount).toBe(1);
    await expect(
      mutateEditableSlackCanvas(second.db, command, {
        readDocument: remote.read,
        mutateDocument: mutateWithResponseLoss,
      }),
    ).resolves.toEqual(saved);
    expect(remote.mutationCount).toBe(1);
  }, 180_000);

  describe("core-only direct-write restrictive content barrier", () => {
    const ownerPrincipal = { kind: "user" as const, id: "UOWNER1480" };
    const withdrawnPrincipal = { kind: "channel" as const, id: "CWITHDRAW1480" };

    async function seedBarrierCanvas() {
      const scaffold = await scaffoldTask(first.db, {
        withoutCheckout: true,
        taskNumber: 9780,
        taskSlug: "canvas-content-barrier",
        withWorker: false,
      });
      const integration = await seedSlackIntegration(first.db, scaffold);
      await seedExternalIdentity(first.db, scaffold, {
        externalUserId: ownerPrincipal.id,
        workspaceId: integration.integration.externalWorkspaceId,
      });
      await first.db.insert(taskChannels).values({
        taskId: scaffold.taskId,
        provider: "slack",
        kind: "dm",
        privacy: "private",
        ownerUserId: scaffold.userId,
        logicalKey: "slack:barrier-owner",
        coordinates: {
          installationId: integration.integration.id,
          channel: "DOWNER1480",
          ownerProviderUserId: ownerPrincipal.id,
        },
        accessRevision: integration.integration.accessRevision,
        bindingRevision: integration.binding.bindingRevision,
      });
      await first.db
        .update(tasks)
        .set({
          integrationOriginChannelKey: "slack:barrier-owner",
        })
        .where(eq(tasks.id, scaffold.taskId));
      const human = { projectId: scaffold.projectId, userId: scaffold.userId };
      // A Library lineage has no private source task. Each task attachment is
      // its own authority reason; withdrawing B cannot withdraw the mapped A.
      const document = await createDocumentAsHuman(first.db, human, {
        placement: "library",
        kind: "canvas",
        title: "Restrictive barrier Canvas",
        body: "## Goal\n\nKeep this exact body until cleanup confirms.",
        rationale: "Exercise independent native attachment authority.",
      });
      await grantDocumentAttachmentAsHuman(first.db, human, {
        taskId: scaffold.taskId,
        documentId: document.id,
        revisionId: document.revision.id,
        role: "reference",
        agentAccess: "edit",
      });
      await first.db.transaction((tx) =>
        armSlackHumanDocumentMentions(tx, {
          hostTaskId: scaffold.taskId,
          documents: [
            {
              documentId: document.id,
              documentProjectId: scaffold.projectId,
              revisionId: document.revision.id,
              attachmentChanged: true,
            },
          ],
        }),
      );
      const withdrawnTaskId = ulid();
      await createTaskWithLifecycle(first.db, {
        task: withTaskExecutionPolicy({
          id: withdrawnTaskId,
          projectId: scaffold.projectId,
          number: 9781,
          slug: "canvas-barrier-withdrawn",
          title: "Independent removable Canvas reader",
          content: "Read the shared native document.",
          workflowId: scaffold.workflowId,
          createdBy: scaffold.userId,
          deliveryCode: "not_required",
          resultRequirement: "optional",
          validationEffort: "off",
        }),
        commandId: ulid(),
        ingress: "scheduler",
        receipt: { scope: "task", scopeId: withdrawnTaskId },
      });
      await installLegacyTaskStatusPreset(first.db, withdrawnTaskId, "running");
      await first.db
        .update(tasks)
        .set({ integrationOriginChannelKey: "slack:barrier-withdrawn" })
        .where(eq(tasks.id, withdrawnTaskId));
      await first.db.insert(taskChannels).values({
        taskId: withdrawnTaskId,
        provider: "slack",
        kind: "thread",
        logicalKey: "slack:barrier-withdrawn",
        coordinates: {
          installationId: integration.integration.id,
          channel: withdrawnPrincipal.id,
          thread_ts: "1700000000.000001",
        },
        accessRevision: integration.integration.accessRevision,
        bindingRevision: integration.binding.bindingRevision,
      });
      resetEnvGatedSlackFake(integration.binding.id);
      const fake = createEnvGatedSlackClient(integration.integration, integration.binding.id);
      const granted = new Set<string>();
      let loseGrantResponse = false;
      let pauseUnknown = false;
      let pauseDelete = false;
      const unknownEntered = barrier();
      const unknownRelease = barrier();
      const deleteEntered = barrier();
      const deleteRelease = barrier();
      const client: typeof fake = {
        ...fake,
        canvasesAccessSet: async (input, attempt) => {
          const isB = input.channel_ids?.[0] === withdrawnPrincipal.id;
          if (isB && pauseUnknown) {
            unknownEntered.release();
            await unknownRelease.wait;
          }
          await fake.canvasesAccessSet(input, attempt);
          granted.add(
            input.channel_ids ? `channel:${input.channel_ids[0]}` : `user:${input.user_ids[0]}`,
          );
          if (isB && loseGrantResponse) {
            loseGrantResponse = false;
            throw new SlackApiError("canvases.access.set", "timeout");
          }
        },
        canvasesAccessDelete: async (input, attempt) => {
          if (input.channel_ids?.[0] === withdrawnPrincipal.id && pauseDelete) {
            deleteEntered.release();
            await deleteRelease.wait;
          }
          await fake.canvasesAccessDelete(input, attempt);
          granted.delete(
            input.channel_ids ? `channel:${input.channel_ids[0]}` : `user:${input.user_ids[0]}`,
          );
        },
      };
      let pass = 0;
      const runPass = (db: AppDb) =>
        runCanvasMirrorLanes(db, {
          now: () => new Date(Date.now() + ++pass * 3_600_000),
          clientFactory: () => client,
        });
      for (let index = 0; index < 8; index += 1) await runPass(first.db);
      const [row] = await first.db
        .select({ document: documents, binding: documentBindings, entity: integrationEntities })
        .from(documents)
        .innerJoin(documentBindings, eq(documentBindings.documentId, documents.id))
        .innerJoin(
          integrationEntities,
          eq(integrationEntities.id, documentBindings.integrationEntityId),
        )
        .where(eq(documents.id, document.id));
      if (!row?.binding.currentObservationId)
        throw new Error("core-only Canvas did not become editable");
      expect((await readCanvasMirror(first.db, document.id)).mirror).toMatchObject({
        status: "active",
        conversionPhase: "editable",
        canvasId: row.entity.externalId,
      });
      expect(granted).toEqual(new Set([`user:${ownerPrincipal.id}`]));
      expect(row.document).toMatchObject({
        placement: "library",
        taskId: null,
        sourceTaskId: null,
      });
      const coreTasks = await first.db
        .select({ id: tasks.id, originChannelKey: tasks.integrationOriginChannelKey })
        .from(tasks)
        .where(inArray(tasks.id, [scaffold.taskId, withdrawnTaskId]));
      expect(Object.fromEntries(coreTasks.map((task) => [task.id, task.originChannelKey]))).toEqual(
        {
          [scaffold.taskId]: "slack:barrier-owner",
          [withdrawnTaskId]: "slack:barrier-withdrawn",
        },
      );
      return {
        scaffold,
        human,
        withdrawnTaskId,
        fake,
        granted,
        runPass,
        ...row,
        document: requireLiveDocumentRow(row.document),
        fakeStateId: integration.binding.id,
        gateCleanup(unknown: boolean) {
          pauseUnknown = unknown;
          pauseDelete = true;
        },
        loseNextGrantResponse() {
          loseGrantResponse = true;
        },
        unknownEntered,
        unknownRelease,
        deleteEntered,
        deleteRelease,
      };
    }

    it.each(["confirmed grant", "grant_unknown landed remotely"])(
      "blocks the same core-only direct command until %s cleanup fully confirms",
      async (grantState) => {
        const row = await seedBarrierCanvas();
        const accessOps = () =>
          readAccessOps(first.db, {
            projectId: row.scaffold.projectId,
            bindingId: row.binding.id,
          });
        const bGrant = async () =>
          (await accessOps()).filter(
            (op) =>
              op.receipt.principalId === withdrawnPrincipal.id &&
              op.receipt.accessIntent === "grant",
          );
        const unknown = grantState === "grant_unknown landed remotely";
        await grantDocumentAttachmentAsHuman(first.db, row.human, {
          taskId: row.withdrawnTaskId,
          documentId: row.document.id,
          revisionId: row.document.currentRevisionId,
          role: "reference",
          agentAccess: "read",
        });
        if (unknown) row.loseNextGrantResponse();
        await row.runPass(first.db);
        expect(await bGrant()).toHaveLength(1);
        expect((await bGrant())[0]?.status).toBe(unknown ? "dispatch_unknown" : "confirmed");
        expect(row.granted).toEqual(
          new Set([`user:${ownerPrincipal.id}`, `channel:${withdrawnPrincipal.id}`]),
        );
        if (unknown) {
          const original = must((await bGrant())[0], "unknown grant missing");
          const step = must(original.step, "unknown grant step missing");
          await first.db
            .update(integrationActionReceiptSteps)
            .set({ dispatchClaimExpiresAt: sql`clock_timestamp() - interval '1 millisecond'` })
            .where(
              and(
                eq(integrationActionReceiptSteps.id, step.id),
                eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
                eq(
                  integrationActionReceiptSteps.dispatchToken,
                  must(step.dispatchToken, "grant token missing"),
                ),
              ),
            );
        }
        await revokeDocumentAttachmentAsHuman(first.db, row.human, {
          taskId: row.withdrawnTaskId,
          documentId: row.document.id,
        });
        const session = buildMcpSession(row.scaffold, "coordinator", {
          taskDeliveryCode: "not_required",
        });
        const input = {
          ref: formatDocumentRevisionRef(
            row.scaffold.projectSlug,
            row.document.seq,
            row.document.version,
          ),
          title: "Writer resumes only after B is gone",
          rationale: "Keep the exact command ready across restrictive cleanup.",
        };
        const command = documentProposalMutationCommand(session, "update_document", 9780);
        const beforeRemote = await row.fake.canvasesDownloadHtml({
          canvas_id: row.entity.externalId,
        });
        const beforeEdits = inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit;
        const revisions = () =>
          first.db
            .select({ id: documentRevisions.id })
            .from(documentRevisions)
            .where(eq(documentRevisions.documentId, row.document.id));
        const beforeRevisions = await revisions();
        const pendingDemand = () =>
          first.db
            .select()
            .from(canvasSyncRequests)
            .where(
              and(
                eq(canvasSyncRequests.projectId, row.scaffold.projectId),
                eq(canvasSyncRequests.documentId, row.document.id),
                eq(canvasSyncRequests.access, true),
              ),
            );
        const blockedWrite = async () => {
          const demandBefore = (await pendingDemand()).length;
          const [attempt] = await Promise.allSettled([
            mcpUpdateProviderDocument(third.db, session, input, command),
          ]);
          expect(attempt.status).toBe("rejected");
          if (attempt.status !== "rejected") throw new Error("content escaped cleanup barrier");
          expect(
            isCanvasAccessCleanupPending(attempt.reason),
            attempt.reason instanceof Error ? attempt.reason.stack : "non-Error rejection",
          ).toBe(true);
          expect(attempt.reason).toMatchObject({
            code: "canvas_access_cleanup_pending",
            retryable: true,
          });
          expect((await pendingDemand()).length).toBe(demandBefore + 1);
          expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(beforeEdits);
          expect(await row.fake.canvasesDownloadHtml({ canvas_id: row.entity.externalId })).toEqual(
            beforeRemote,
          );
          expect(await revisions()).toEqual(beforeRevisions);
          const current = await commandStep(command.commandId);
          expect(current.step).toMatchObject({
            state: "ready",
            dispatchedAt: null,
            confirmedAt: null,
          });
          expect(
            await first.db
              .select()
              .from(events)
              .where(eq(events.dedupeKey, `document-mutation:${command.commandId}`)),
          ).toEqual([]);
          await assertSessionConnectionFree(third);
          return current;
        };
        row.gateCleanup(unknown);
        const cleanup = row.runPass(second.db);
        try {
          await (unknown ? row.unknownEntered.wait : row.deleteEntered.wait);
          await assertSessionConnectionFree(second);
          const ready = await blockedWrite();
          if (unknown) {
            expect((await bGrant())[0]?.status).toBe("dispatch_unknown");
            row.unknownRelease.release();
            await row.deleteEntered.wait;
            await assertSessionConnectionFree(second);
            // The re-sent unknown grant is confirmed, but the revoke has not
            // reached Slack. This is a distinct restrictive barrier interval.
            expect((await bGrant())[0]?.status).toBe("confirmed");
            expect(await blockedWrite()).toMatchObject({
              receiptId: ready.receiptId,
              step: { id: ready.step.id },
            });
          }
          const revoke = (await accessOps()).filter(
            (op) =>
              op.receipt.principalId === withdrawnPrincipal.id &&
              op.receipt.accessIntent === "revoke",
          );
          expect(revoke).toHaveLength(1);
          expect(revoke[0]?.status).toBe("dispatch_unknown");
          expect(row.granted.has(`channel:${withdrawnPrincipal.id}`)).toBe(true);
          row.deleteRelease.release();
          await cleanup;
          expect(row.granted).toEqual(new Set([`user:${ownerPrincipal.id}`]));
          expect(
            (await accessOps())
              .filter(
                (op) =>
                  op.receipt.principalId === withdrawnPrincipal.id &&
                  op.receipt.accessIntent === "revoke",
              )
              .map((op) => op.status),
          ).toEqual(["confirmed"]);
          const saved = await mcpUpdateProviderDocument(third.db, session, input, command);
          expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(
            beforeEdits + 1,
          );
          expect(await commandStep(command.commandId)).toMatchObject({
            receiptId: ready.receiptId,
            step: { id: ready.step.id, state: "confirmed" },
          });
          expect(await revisions()).toHaveLength(beforeRevisions.length + 1);
          const afterRemote = await row.fake.canvasesDownloadHtml({
            canvas_id: row.entity.externalId,
          });
          expect(afterRemote.title).toBe(input.title);
          expect(afterRemote.html).toBe(beforeRemote.html);
          await expect(
            mcpUpdateProviderDocument(fourth.db, session, input, command),
          ).resolves.toEqual(saved);
          expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(
            beforeEdits + 1,
          );
          expect(await revisions()).toHaveLength(beforeRevisions.length + 1);
          expect(row.granted).toEqual(new Set([`user:${ownerPrincipal.id}`]));
        } finally {
          row.unknownRelease.release();
          row.deleteRelease.release();
          await cleanup;
        }
      },
      180_000,
    );
  });

  it("replays the confirmed revision after outcome-write loss and a newer provider revision", async () => {
    const row = await seedPublicEditableCanvas({
      suffix: "outcome",
      taskNumber: 9770,
    });
    const session = buildMcpSession(row.scaffold, "coordinator", {
      taskDeliveryCode: "not_required",
    });
    const input = {
      ref: formatDocumentRevisionRef(
        row.scaffold.projectSlug,
        row.document.seq,
        row.document.version,
      ),
      title: "Confirmed direct provider revision",
      rationale: "Pin replay to the revision confirmed for this command.",
    };
    const command = documentProposalMutationCommand(session, "update_document", 9770);
    const beforeDispatches = inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit;

    await expect(
      mcpUpdateProviderDocument(first.db, session, input, command, {
        afterProviderMutation: () => Promise.reject(new Error("outcome write lost")),
      }),
    ).rejects.toThrow("outcome write lost");
    expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(beforeDispatches + 1);
    expect(
      await first.db
        .select()
        .from(events)
        .where(eq(events.dedupeKey, `document-mutation:${command.commandId}`)),
    ).toEqual([]);

    const [confirmed] = await first.db
      .select({ version: documents.version })
      .from(documents)
      .where(eq(documents.id, row.document.id));
    if (confirmed?.version === null || confirmed?.version === undefined) {
      throw new Error("confirmed provider revision missing");
    }
    const confirmedRef = formatDocumentRevisionRef(
      row.scaffold.projectSlug,
      row.document.seq,
      confirmed.version,
    );

    applyEnvGatedSlackFakeCanvasHumanEdit(row.fakeStateId, row.canvasId, {
      operation: "replace_matching_block",
      containsText: "Keep the human edit.",
      markdown: "Keep the newer human edit.",
    });
    await expect(
      pullEditableSlackCanvas(second.db, {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        force: true,
        actor: { kind: "system" },
      }),
    ).resolves.toMatchObject({ kind: "content_changed" });
    const [advanced] = await first.db
      .select({ version: documents.version })
      .from(documents)
      .where(eq(documents.id, row.document.id));
    expect(advanced?.version).toBeGreaterThan(confirmed.version);

    await expect(mcpUpdateProviderDocument(first.db, session, input, command)).resolves.toEqual({
      result_ref: confirmedRef,
    });
    expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(beforeDispatches + 1);
    await expect(
      mcpUpdateProviderDocument(
        first.db,
        session,
        { ...input, rationale: "Different canonical payload." },
        command,
      ),
    ).rejects.toThrow(/already used with different arguments/i);
    expect(inspectEnvGatedSlackFake(row.fakeStateId).total.canvasesEdit).toBe(beforeDispatches + 1);
  }, 180_000);

  it("joins an exact replay while one caller owns read-back reconciliation", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const command = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      baseRevisionId: row.document.currentRevisionId,
      baseObservationId: row.observation.id,
      commandId: "canvas-replay-during-reconciliation",
      proposed: { title: "Reconcile once", body },
      actor: { kind: "user" as const, userId: row.scaffold.userId },
    };
    await expect(
      mutateEditableSlackCanvas(first.db, command, {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
        afterProviderCall: () => Promise.reject(new Error("simulated owner loss")),
      }),
    ).rejects.toThrow("simulated owner loss");
    expect(remote.mutationCount).toBe(1);
    await expireCommandStep(command.commandId);

    const reconciliationClaimed = barrier();
    const releaseReconciliation = barrier();
    const owner = mutateEditableSlackCanvas(first.db, command, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
      afterReconciliationClaim: async () => {
        reconciliationClaimed.release();
        await releaseReconciliation.wait;
      },
    });
    await reconciliationClaimed.wait;
    const replay = mutateEditableSlackCanvas(second.db, command, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseReconciliation.release();
    const [ownerResult, replayResult] = await Promise.all([owner, replay]);
    expect(replayResult).toEqual(ownerResult);
    expect(ownerResult).toMatchObject({ kind: "saved", appliedSteps: 1 });
    expect(remote.mutationCount).toBe(1);
  }, 180_000);

  it("rejects changed payload competition instead of joining its logical step", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const receiptLoaded = barrier();
    const releaseWinner = barrier();
    const baseCommand = {
      projectId: row.scaffold.projectId,
      documentId: row.document.id,
      baseRevisionId: row.document.currentRevisionId,
      baseObservationId: row.observation.id,
      commandId: "canvas-changed-payload-competition",
      documentMutationRequestHash: "a".repeat(64),
      proposed: { title: "Winning exact payload", body },
      actor: { kind: "user" as const, userId: row.scaffold.userId },
    };
    const winner = mutateEditableSlackCanvas(first.db, baseCommand, {
      readDocument: remote.read,
      mutateDocument: remote.mutate,
      afterReceiptLoaded: async () => {
        receiptLoaded.release();
        await releaseWinner.wait;
      },
    });
    await receiptLoaded.wait;
    await expect(
      mutateEditableSlackCanvas(
        second.db,
        { ...baseCommand, proposed: { title: "Different payload", body } },
        { readDocument: remote.read, mutateDocument: remote.mutate },
      ),
    ).rejects.toThrow("provider_receipt_conflict");
    await expect(
      mutateEditableSlackCanvas(
        second.db,
        { ...baseCommand, documentMutationRequestHash: "b".repeat(64) },
        { readDocument: remote.read, mutateDocument: remote.mutate },
      ),
    ).rejects.toThrow("provider_receipt_conflict");
    releaseWinner.release();
    await expect(winner).resolves.toMatchObject({ kind: "saved", appliedSteps: 1 });
    expect(remote.mutationCount).toBe(1);
    const [receipt] = await first.db
      .select({ id: integrationActionReceipts.id })
      .from(integrationActionReceipts)
      .where(eq(integrationActionReceipts.idempotencyKey, baseCommand.commandId));
    if (!receipt) throw new Error("missing changed-payload receipt");
    const durableSteps = await first.db
      .select()
      .from(integrationActionReceiptSteps)
      .where(eq(integrationActionReceiptSteps.receiptId, receipt.id));
    expect(durableSteps).toHaveLength(1);
  }, 180_000);

  it("fences a provider mutation when a local observation advances before dispatch", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    let raced = false;
    await expect(
      mutateEditableSlackCanvas(
        first.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          baseRevisionId: row.document.currentRevisionId,
          baseObservationId: row.observation.id,
          commandId: "canvas-pre-dispatch-race",
          proposed: { title: "Stale dispatch title", body },
          actor: { kind: "user", userId: row.scaffold.userId },
        },
        {
          readDocument: remote.read,
          mutateDocument: remote.mutate,
          beforeDispatch: async () => {
            if (raced) return;
            raced = true;
            remote.replaceBody("Keep the human edit", "Slack advanced before dispatch.");
            const pulled = await pullEditableSlackCanvas(
              second.db,
              {
                projectId: row.scaffold.projectId,
                documentId: row.document.id,
                force: true,
                actor: { kind: "system" },
              },
              { readDocument: remote.read },
            );
            expect(pulled).toMatchObject({ kind: "content_changed" });
          },
        },
      ),
    ).rejects.toThrow("provider_mutation_fence_stale");
    expect(remote.mutationCount).toBe(0);
  }, 180_000);

  it("refuses an exact-version update when Slack advances after receipt loading", async () => {
    const row = await seedEditableCanvas();
    const remote = mutableRemote(row);
    const body = row.document.body;
    const outcome = await mutateEditableSlackCanvas(
      first.db,
      {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        baseRevisionId: row.document.currentRevisionId,
        baseObservationId: row.observation.id,
        commandId: "canvas-stale-version-after-receipt",
        expectedDocumentVersion: row.document.version,
        proposed: { title: "Stale manager title", body },
        actor: { kind: "user", userId: row.scaffold.userId },
      },
      {
        readDocument: remote.read,
        mutateDocument: remote.mutate,
        afterReceiptLoaded: () => {
          remote.replaceBody("Keep the human edit", "Slack advanced after receipt loading.");
          return Promise.resolve();
        },
      },
    );
    expect(outcome).toMatchObject({ kind: "stale_version", version: row.document.version + 1 });
    expect(remote.mutationCount).toBe(0);
    const [stored] = await first.db
      .select({ body: documents.body })
      .from(documents)
      .where(eq(documents.id, row.document.id));
    expect(stored?.body).toContain("Slack advanced after receipt loading.");
    expect(stored?.body).not.toContain("Stale manager title");
  }, 180_000);

  it.each(["provider_response", "read_back"] as const)(
    "reconciles without replay after a crash at the %s boundary",
    async (boundary) => {
      const row = await seedEditableCanvas();
      const remote = mutableRemote(row);
      const body = row.document.body;
      const command = {
        projectId: row.scaffold.projectId,
        documentId: row.document.id,
        baseRevisionId: row.document.currentRevisionId,
        baseObservationId: row.observation.id,
        commandId: `canvas-${boundary}-crash`,
        proposed: { title: `Recovered ${boundary}`, body },
        actor: { kind: "user" as const, userId: row.scaffold.userId },
      };
      let crashArmed = true;
      const crashOnce = () => {
        if (!crashArmed) return Promise.resolve();
        crashArmed = false;
        return Promise.reject(new Error("simulated process crash"));
      };
      await expect(
        mutateEditableSlackCanvas(first.db, command, {
          readDocument: remote.read,
          mutateDocument: remote.mutate,
          ...(boundary === "provider_response"
            ? { afterProviderCall: crashOnce }
            : { afterUncertainReadBack: crashOnce }),
        }),
      ).rejects.toThrow("simulated process crash");
      expect(remote.mutationCount).toBe(1);
      await expireCommandStep(command.commandId);

      await expect(
        mutateEditableSlackCanvas(first.db, command, {
          readDocument: remote.read,
          mutateDocument: remote.mutate,
        }),
      ).resolves.toMatchObject({ kind: "saved", appliedSteps: 1 });
      expect(remote.mutationCount).toBe(1);
    },
    180_000,
  );

  describe("receipt confirm advancing the writer's attachment", () => {
    const GATE = "canvas-receipt-confirm-gate";

    /**
     * Park every receipt confirmation after its UPDATE, on an advisory lock a
     * gate session holds. The parked transaction keeps whatever it locked
     * before the receipt row and the receipt row itself.
     */
    async function parkReceiptConfirm(gate: PostgresSession, name: string): Promise<void> {
      await first.query(`
        CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock(hashtext('${GATE}'));
          RETURN NEW;
        END $$`);
      await first.query(`
        CREATE TRIGGER ${name} AFTER UPDATE ON integration_action_receipts
        FOR EACH ROW WHEN (OLD.state = 'ambiguous' AND NEW.state = 'confirmed')
        EXECUTE FUNCTION ${name}()`);
      await gate.query("BEGIN");
      await gate.query("SELECT pg_advisory_xact_lock(hashtext($1))", [GATE]);
    }

    async function attachedWrite(suffix: string, taskNumber: number) {
      const row = await seedEditableCanvas({ suffix, taskNumber, attached: true });
      const remote = mutableRemote(row);
      const actor = providerActorFromSession(
        buildMcpSession(row.scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
      );
      const run = (db: AppDb) =>
        mutateEditableSlackCanvas(
          db,
          {
            projectId: row.scaffold.projectId,
            documentId: row.document.id,
            baseRevisionId: row.document.currentRevisionId,
            baseObservationId: row.observation.id,
            commandId: `canvas-attached-${suffix}`,
            expectedDocumentVersion: row.document.version,
            proposed: {
              title: row.document.title,
              body: row.document.body.replace("Ship safely.", "Ship it today."),
            },
            actor,
          },
          { readDocument: remote.read, mutateDocument: remote.mutate },
        );
      return { row, remote, run };
    }

    function submit(
      db: AppDb,
      row: Awaited<ReturnType<typeof seedEditableCanvas>>,
      include: string[],
    ) {
      return commitResultSubmission(db, {
        taskId: row.scaffold.taskId,
        projectId: row.scaffold.projectId,
        coordinatorAgentId: row.scaffold.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: `canvas-attached-submit-${row.document.id}`,
          summary: "Done.",
          include,
        },
        repository: null,
      });
    }

    async function consumed(documentId: string, taskId?: string): Promise<string | null> {
      const [attachment] = await env.readCommitted<{ consumed_revision_id: string | null }>(
        `SELECT consumed_revision_id FROM task_attachments
          WHERE document_id = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR task_id = $2)`,
        [documentId, taskId ?? null],
      );
      return attachment?.consumed_revision_id ?? null;
    }

    async function latestRevision(documentId: string) {
      const [document] = await env.readCommitted<{ current_revision_id: string; version: number }>(
        "SELECT current_revision_id, version FROM documents WHERE id = $1",
        [documentId],
      );
      if (!document) throw new Error("missing document");
      return document;
    }

    /**
     * Deadlocks the database has detected. `withDbRetry` replays a 40P01
     * victim, so a crossed lock order surfaces here and in no return value.
     * Each racing backend flushes its counters first.
     */
    async function deadlocks(): Promise<number> {
      for (const session of [second, third, fourth]) {
        await session.query("SELECT pg_stat_force_next_flush()");
        await session.query("SELECT 1");
      }
      const [row] = await env.readCommitted<{ deadlocks: string }>(
        "SELECT deadlocks::text FROM pg_stat_database WHERE datname = current_database()",
      );
      return Number(row?.deadlocks ?? Number.NaN);
    }

    function expectNoPgError<T>(result: PromiseSettledResult<T>): void {
      if (result.status === "fulfilled") return;
      const error =
        result.reason instanceof Error ? result.reason : new Error(String(result.reason));
      // An application refusal carries no SQLSTATE.
      expect(pgErrorInfo(error)).toEqual({ message: error.message });
    }

    it("makes a submission of the written revision wait for the confirm, then accept it", async () => {
      const { row, run } = await attachedWrite("attached_include", 9671);
      // Only an automated task accepts its Result without a member.
      const [seeded] = await first.db
        .select({ executionPolicy: tasks.executionPolicy })
        .from(tasks)
        .where(eq(tasks.id, row.scaffold.taskId));
      if (!seeded) throw new Error("missing task");
      await updateTaskPolicy(first.db, row.scaffold.taskId, {
        executionPolicy: { ...seeded.executionPolicy, autonomous: true },
      });
      const deadlocksBefore = await deadlocks();
      const gate = await env.session("receipt confirm gate");
      await parkReceiptConfirm(gate, "park_confirm_include");
      const writing = run(third.db);
      await env.waitUntilBlocked(third);
      const written = await latestRevision(row.document.id);
      expect(written.version).toBe(row.document.version + 1);
      const submitting = submit(fourth.db, row, [
        formatDocumentRevisionRef(row.scaffold.projectSlug, row.document.seq, written.version),
      ]);
      await env.waitUntilBlocked(fourth);
      await gate.query("COMMIT");
      const [write, submission] = await Promise.allSettled([writing, submitting]);
      expectNoPgError(write);
      expectNoPgError(submission);
      expect(write).toMatchObject({ status: "fulfilled", value: { kind: "saved" } });
      expect(submission.status).toBe("fulfilled");
      expect(await consumed(row.document.id)).toBe(written.current_revision_id);
      const attempts = await env.readCommitted<{ state: string }>(
        "SELECT state FROM result_attempts WHERE task_id = $1",
        [row.scaffold.taskId],
      );
      expect(attempts.map((attempt) => attempt.state)).toEqual(["accepted"]);
      // A bounded invalidation pass can time out on the parked confirm's task
      // lock. Its durable intent must still settle on a later due pass.
      const intents = await first.db
        .select()
        .from(resultInputInvalidationIntents)
        .where(eq(resultInputInvalidationIntents.projectId, row.scaffold.projectId));
      expect(intents.length).toBeGreaterThan(0);
      expect(
        await drainResultInputInvalidationIntents(first.db, {
          ids: intents.map((intent) => intent.id),
          now: new Date(Math.max(...intents.map((intent) => intent.availableAt.getTime()))),
        }),
      ).toMatchObject({ deferred: 0, failed: 0 });
      const settledIntents = await first.db
        .select({ consumedAt: resultInputInvalidationIntents.consumedAt })
        .from(resultInputInvalidationIntents)
        .where(eq(resultInputInvalidationIntents.projectId, row.scaffold.projectId));
      expect(settledIntents).toHaveLength(intents.length);
      expect(settledIntents.every((intent) => intent.consumedAt !== null)).toBe(true);
      expect(await deadlocks()).toBe(deadlocksBefore);
    }, 180_000);

    it("orders an auto-accepting submission and the confirm without a deadlock", async () => {
      const { row, run } = await attachedWrite("attached_itemless", 9672);
      const deadlocksBefore = await deadlocks();
      const gate = await env.session("receipt confirm gate");
      await parkReceiptConfirm(gate, "park_confirm_itemless");
      const writing = run(third.db);
      await env.waitUntilBlocked(third);
      // No include: the submission's items do not wait on the advance, so it
      // reaches the acceptance gate's receipt lock unless the confirm holds
      // the task first.
      const submitting = submit(fourth.db, row, []);
      await env.waitUntilBlocked(fourth);
      await gate.query("COMMIT");
      const [write, submission] = await Promise.allSettled([writing, submitting]);
      expectNoPgError(write);
      expectNoPgError(submission);
      expect(write).toMatchObject({ status: "fulfilled", value: { kind: "saved" } });
      expect(submission.status).toBe("fulfilled");
      expect(await consumed(row.document.id)).toBe(
        (await latestRevision(row.document.id)).current_revision_id,
      );
      expect(await deadlocks()).toBe(deadlocksBefore);
    }, 180_000);

    it("serializes a mirror pull with the parked confirm", async () => {
      const { row, remote, run } = await attachedWrite("attached_pull", 9673);
      const deadlocksBefore = await deadlocks();
      const gate = await env.session("receipt confirm gate");
      await parkReceiptConfirm(gate, "park_confirm_pull");
      const writing = run(third.db);
      await env.waitUntilBlocked(third);
      const written = await latestRevision(row.document.id);
      remote.replaceBody("Keep the human edit.", "Slack edited Safety.");
      const pulling = pullEditableSlackCanvas(
        second.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          force: true,
          actor: { kind: "system" },
        },
        { readDocument: remote.read },
      );
      // The confirm holds TASK_ROW_LOCK through its receipt update. The pull
      // must wait on that owner before it can finish its content/card work.
      expect(await env.waitUntilBlocked(second, { operation: pulling })).toContain(third.pid);
      await gate.query("COMMIT");
      const [write, pull] = await Promise.allSettled([writing, pulling]);
      expectNoPgError(write);
      expectNoPgError(pull);
      expect(pull).toMatchObject({ status: "fulfilled", value: { kind: "content_changed" } });
      expect(write).toMatchObject({ status: "fulfilled", value: { kind: "saved" } });
      // The task saw its own write, not the later Slack edit.
      expect(await consumed(row.document.id)).toBe(written.current_revision_id);
      expect((await latestRevision(row.document.id)).version).toBe(written.version + 1);
      expect(await deadlocks()).toBe(deadlocksBefore);
    }, 180_000);

    it("orders a task read of the document and the confirm without a deadlock", async () => {
      const { row, remote } = await attachedWrite("attached_read", 9674);
      const deadlocksBefore = await deadlocks();
      // The read's pull reaches Slack through the registry.
      const requireProvider = providerRegistry.require.bind(providerRegistry);
      vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
        const adapter = requireProvider(provider, capability);
        return provider === "slack" ? { ...adapter, readDocument: remote.read } : adapter;
      });
      const converged = barrier();
      const confirm = barrier();
      const writing = mutateEditableSlackCanvas(
        third.db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          baseRevisionId: row.document.currentRevisionId,
          baseObservationId: row.observation.id,
          commandId: "canvas-attached-read",
          expectedDocumentVersion: row.document.version,
          proposed: {
            title: row.document.title,
            body: row.document.body.replace("Ship safely.", "Ship it today."),
          },
          actor: providerActorFromSession(
            buildMcpSession(row.scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
          ),
        },
        {
          readDocument: remote.read,
          mutateDocument: remote.mutate,
          beforeReceiptConfirm: async () => {
            converged.release();
            await confirm.wait;
          },
        },
      );
      await converged.wait;
      const written = await latestRevision(row.document.id);
      expect(written.version).toBe(row.document.version + 1);
      // The read locks the task FOR NO KEY UPDATE and the document, then parks on the
      // document kind before it reaches the attachment.
      const gate = await env.session("document kind gate");
      await gate.query("BEGIN");
      await gate.query(
        "SELECT 1 FROM document_kinds WHERE project_id = $1 AND name = $2 FOR UPDATE",
        [row.scaffold.projectId, row.document.kind],
      );
      const reading = resolveMcpDocumentRead(
        second.db,
        buildMcpSession(row.scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
        formatDocumentRef(row.scaffold.projectSlug, row.document.seq),
      );
      await env.waitUntilBlocked(second);
      // The confirm waits for the read at TASK_ROW_LOCK, before its attachment or receipt.
      confirm.release();
      expect(await env.waitUntilBlocked(third, { operation: writing })).toContain(second.pid);
      await gate.query("COMMIT");
      const [write, read] = await Promise.allSettled([writing, reading]);
      expectNoPgError(write);
      expectNoPgError(read);
      expect(write).toMatchObject({ status: "fulfilled", value: { kind: "saved" } });
      expect(read.status).toBe("fulfilled");
      // The read advanced consumption to the written revision; the confirm found
      // it there and left it.
      expect(await consumed(row.document.id)).toBe(written.current_revision_id);
      expect((await latestRevision(row.document.id)).version).toBe(written.version);
      expect(await deadlocks()).toBe(deadlocksBefore);
    }, 180_000);

    /** A second task in the document's project, holding the document with edit access. */
    async function secondWriter(
      row: Awaited<ReturnType<typeof seedEditableCanvas>>,
      taskNumber: number,
    ) {
      const taskId = ulid();
      await createTaskWithLifecycle(first.db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId: row.scaffold.projectId,
          number: taskNumber,
          slug: `canvas-race-second-${String(taskNumber)}`,
          title: "Second Canvas writer",
          content: "Edit the bound Canvas.",
          workflowId: row.scaffold.workflowId,
          createdBy: row.scaffold.userId,
          deliveryCode: "not_required",
          resultRequirement: "optional",
          validationEffort: "off",
        }),
        commandId: ulid(),
        ingress: "scheduler",
        receipt: { scope: "task", scopeId: taskId },
      });
      await installLegacyTaskStatusPreset(first.db, taskId, "running");
      const [coordinator] = await first.db
        .insert(agents)
        .values({
          taskId,
          roleId: row.scaffold.coordinatorRoleId,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "/w-second",
          branchName: "b-second",
          wireName: "coordinator",
          instanceIndex: 1,
        })
        .returning();
      if (!coordinator) throw new Error("second writer coordinator missing");
      await first.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId,
          agentId: coordinator.id,
          dedupeKey: `canvas-race-second:${String(coordinator.id)}`,
          previousLifecycleEventId: null,
          source: "system",
          payload: {
            type: "AgentLifecycleCreated",
            agentId: coordinator.id,
            executionGeneration: coordinator.executionGeneration,
          },
        }),
      );
      await first.db.update(agents).set({ state: "working" }).where(eq(agents.id, coordinator.id));
      const scaffold = await scaffoldTaskView(first.db, row.scaffold, taskId);
      await grantDocumentAttachmentAsHuman(
        first.db,
        { projectId: row.scaffold.projectId, userId: row.scaffold.userId },
        {
          taskId,
          documentId: row.document.id,
          revisionId: row.document.currentRevisionId,
          role: "reference",
          agentAccess: "edit",
        },
      );
      return scaffold;
    }

    function writeAs(
      db: AppDb,
      row: Awaited<ReturnType<typeof seedEditableCanvas>>,
      scaffold: Awaited<ReturnType<typeof scaffoldTask>>,
      remote: ReturnType<typeof mutableRemote>,
      input: {
        commandId: string;
        from: string;
        to: string;
        base?: { revisionId: string; observationId: string; version: number; body: string };
      },
      hooks: { afterDispatch?: () => Promise<void> } = {},
    ) {
      const base = input.base ?? {
        revisionId: row.document.currentRevisionId,
        observationId: row.observation.id,
        version: row.document.version,
        body: row.document.body,
      };
      return mutateEditableSlackCanvas(
        db,
        {
          projectId: row.scaffold.projectId,
          documentId: row.document.id,
          baseRevisionId: base.revisionId,
          baseObservationId: base.observationId,
          commandId: input.commandId,
          expectedDocumentVersion: base.version,
          proposed: {
            title: row.document.title,
            body: base.body.replace(input.from, input.to),
          },
          actor: providerActorFromSession(
            buildMcpSession(scaffold, "coordinator", { taskDeliveryCode: "not_required" }),
          ),
        },
        { readDocument: remote.read, mutateDocument: remote.mutate, ...hooks },
      );
    }

    /** Writer one passes the dispatch fence and parks before Slack; writer two then writes. */
    async function raceInFlightWrite(
      suffix: string,
      taskNumber: number,
      secondEdit: { from: string; to: string },
    ) {
      const row = await seedEditableCanvas({ suffix, taskNumber, attached: true });
      const other = await secondWriter(row, taskNumber + 1);
      const remote = mutableRemote(row);
      const deadlocksBefore = await deadlocks();
      const dispatched = barrier();
      const resume = barrier();
      const firstWrite = writeAs(
        third.db,
        row,
        row.scaffold,
        remote,
        { commandId: `${suffix}-one`, from: "Ship safely.", to: "Ship it today." },
        {
          afterDispatch: async () => {
            dispatched.release();
            await resume.wait;
          },
        },
      );
      await dispatched.wait;
      const [second] = await Promise.allSettled([
        writeAs(fourth.db, row, other, remote, { commandId: `${suffix}-two`, ...secondEdit }),
      ]);
      resume.release();
      const [first] = await Promise.allSettled([firstWrite]);
      expectNoPgError(first);
      expectNoPgError(second);
      expect(first).toMatchObject({ status: "fulfilled", value: { kind: "saved" } });
      // The second write stops at its dispatch fence before reaching Slack.
      expect(second.status).toBe("rejected");
      expect(second.status === "rejected" ? String(second.reason) : "").toMatch(
        /conflict: another write to this Slack canvas is still in flight/,
      );
      const written = await latestRevision(row.document.id);
      expect(written.version).toBe(row.document.version + 1);
      expect(remote.markdown).toContain("Ship it today.");
      expect(remote.markdown).not.toContain(secondEdit.to);
      // Writer one's write was clean; writer two wrote nothing.
      expect(await consumed(row.document.id, row.scaffold.taskId)).toBe(
        written.current_revision_id,
      );
      expect(await consumed(row.document.id, other.taskId)).toBe(row.document.currentRevisionId);
      expect(await deadlocks()).toBe(deadlocksBefore);
      return { row, other, remote, written, deadlocksBefore };
    }

    it("refuses a second task's write of the same Canvas block while another write is in flight", async () => {
      // Slack keeps the last write of a block. Without the in-flight check the
      // parked first write lands after the second and erases it.
      const { row } = await raceInFlightWrite("same_block", 9675, {
        from: "Ship safely.",
        to: "Ship next week.",
      });
      expect((await latestRevision(row.document.id)).version).toBe(row.document.version + 1);
    }, 180_000);

    it("refuses a second task's write of another Canvas block while a write is in flight, then merges its retry", async () => {
      const { row, other, remote, written, deadlocksBefore } = await raceInFlightWrite(
        "other_block",
        9677,
        { from: "Keep the human edit.", to: "Keep both edits." },
      );
      // Writer two follows the refusal: it reads the document, then re-applies
      // its edit onto what it read.
      const requireProvider = providerRegistry.require.bind(providerRegistry);
      vi.spyOn(providerRegistry, "require").mockImplementation((provider, capability) => {
        const adapter = requireProvider(provider, capability);
        return provider === "slack" ? { ...adapter, readDocument: remote.read } : adapter;
      });
      const read = await resolveMcpDocumentRead(
        fourth.db,
        buildMcpSession(other, "coordinator", { taskDeliveryCode: "not_required" }),
        formatDocumentRef(row.scaffold.projectSlug, row.document.seq),
      );
      expect(read.revisionId).toBe(written.current_revision_id);
      const [binding] = await env.readCommitted<{ current_observation_id: string }>(
        "SELECT current_observation_id FROM document_bindings WHERE document_id = $1",
        [row.document.id],
      );
      if (!binding) throw new Error("missing binding");
      const retry = await writeAs(fourth.db, row, other, remote, {
        commandId: "other_block-retry",
        from: "Keep the human edit.",
        to: "Keep both edits.",
        base: {
          revisionId: written.current_revision_id,
          observationId: binding.current_observation_id,
          version: written.version,
          body: read.body,
        },
      });
      expect(retry).toMatchObject({ kind: "saved", version: written.version + 1 });
      const merged = await latestRevision(row.document.id);
      const final = await env.readCommitted<{ body: string }>(
        "SELECT body FROM documents WHERE id = $1",
        [row.document.id],
      );
      expect(final[0]?.body).toContain("Ship it today.");
      expect(final[0]?.body).toContain("Keep both edits.");
      expect(remote.markdown).toBe(final[0]?.body);
      // Writer two read writer one's revision and wrote onto it, so its
      // attachment moves to its own write; writer one's stays at its write.
      expect(await consumed(row.document.id, other.taskId)).toBe(merged.current_revision_id);
      expect(await consumed(row.document.id, row.scaffold.taskId)).toBe(
        written.current_revision_id,
      );
      expect(await deadlocks()).toBe(deadlocksBefore);
    }, 180_000);
  });
});
