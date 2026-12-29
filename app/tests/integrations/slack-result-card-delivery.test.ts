import { runResultCardProjectionRefreshBatch } from "../helpers/result-card-projection-refresh";
import { slackCardCompletion } from "../helpers/slack-card-completion";
import { type SlackCardCompletionTarget } from "../helpers/slack-card-completion";
import { readSlackResultCardCompletionEvidence } from "@/server/integrations/slack/e2e-result-card-assertions";
import * as cardProjections from "@/server/integrations/slack/result-card-projections";
import * as userSignals from "@/server/engine/user-signals";
import * as entityPublication from "@/server/task-state/entity-publication";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { pruneIntegrationOutbox } from "@/server/integrations/outbound/retention";
import * as slackStorage from "@/server/integrations/slack/provider-storage";
import * as slackAccess from "@/server/integrations/slack/access";
import { createCanvasHostResolution } from "@/server/integrations/slack/canvas-binding-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { flushBackgroundWork } from "@/server/engine/background";
import { resultAcceptanceRefusalWarning } from "@/lib/result-acceptance-refusal";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isJsonObject, type JsonValue, type JsonObject } from "@/lib/json-value";
import {
  normalizeSlackPress,
  parseSlackCapabilityValue,
  slackCapabilityActionId,
  slackCapabilityValue,
} from "@/server/integrations/slack/press-normalize";
import {
  canvasPublicationDemandAuthorityCurrent,
  readCanvasPublicationDemand,
} from "@/server/integrations/slack/canvas-publication-demand";
import {
  prepareResultDocumentPublicationChoices,
  readResultDocumentPublicationControls,
} from "@/server/engine/results/document-publication";
import { prepareHardDelete } from "@/server/engine/hard-delete";
import { prepareTaskDocumentsForRetention } from "@/server/db/wave1-deletion";
import { createDocumentAsHuman, promoteDocumentAsHuman } from "@/server/engine/documents";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import {
  updateDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { readCanvasAccessEntitlements } from "@/server/integrations/slack/canvas-access-entitlements";
import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { createDisclosureGrant } from "@/server/integrations/outbound/disclosure-grants";
import * as dueWorkClock from "@/server/scheduler/due-work-time";
import { verifyCapabilityTarget } from "@/server/integrations/routing/capabilities";
import { admitAndProcessNow } from "@/server/integrations/routing/admission";
import { processSlackPressInline } from "@/server/integrations/slack/press-response";
import { ulid } from "ulid";
import {
  events,
  taskStates,
  integrationDeliveryFailures,
  resultAttempts,
  resultReviews,
  agents,
  pendingAgentInputs,
  resultItems,
  taskResults,
  taskEffects,
  tasks,
  taskChannels,
  projectLoops,
  slackResultCardProjections,
  slackResultCardRenders,
  integrationOutbox,
  accountIntegrations,
  externalFailureCauses,
  integrationReceipts,
  integrationInbox,
  integrationDisclosureGrants,
  slackCanvasPublishRequests,
  slackCanvasPublicationDocuments,
  canvasSyncRequests,
  documentBindings,
  documents,
  documentRevisions,
  members,
  users,
} from "@/server/db/schema";
import {
  bumpResultCards,
  requestResultCardDeletion,
  bumpPublishedResultCardsForDocument,
} from "@/server/db/result-card-bumps";
import {
  createIntegrationOutboxDispatchJob,
  createIntegrationOutboxReconcileJob,
} from "@/server/integrations/outbound/processor";
import { createDisclosedResultCardProjections } from "@/server/integrations/slack/result-card-projections";
import { createIntegrationDeliveryFailuresJob } from "@/server/integrations/outbound/delivery-failures";
import { enqueueOutboxOp } from "@/server/integrations/outbound/enqueue";
import { armChannelTerminalResult } from "@/server/integrations/outbound/lifecycle";
import { prepareLoopSeed } from "@/server/integrations/routing/metadata-authority";
import { seedLoops } from "@/server/integrations/slack/loop-seeds";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  buildMcpSession,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  seedSlackIntegration,
  seedSlackBinding,
  seedSlackProjectAccess,
  seedSlackAccountIntegration,
  seedExternalIdentity,
} from "../helpers/slack";
import { createFakeSlackClient, type FakeSlackClient } from "../helpers/fake-slack";
import {
  seedSlackReviewFixture,
  mintReviewToken,
  runCoreResultCardPass,
  REVIEWER_SLACK_USER,
  type SlackReviewFixture,
} from "../helpers/slack-review-capability";
import {
  actWithSlackReviewPublicationCapability,
  decideWithSlackReviewCapability,
} from "@/server/integrations/slack/review-capability";
import { must } from "../helpers/assert";
import {
  SLACK_MESSAGE_METADATA_MAX_BYTES,
  WORK_OBJECT_ENTITY_MAX_BYTES,
} from "@/server/integrations/slack/block-text";
describe("core Result card projections", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let s: ScaffoldResult;
  let fake: FakeSlackClient;
  let attemptId: string;
  let installationId: string;
  const originalPublicOrigin = process.env.UNC_PUBLIC_URL;

  beforeEach(async () => {
    process.env.UNC_PUBLIC_URL = "https://unc.example";
    ({ db, pglite } = await createTestDatabase());
    s = await scaffoldTask(db, { taskNumber: 7151, taskSlug: "core-result-card" });
    const { integration, binding } = await seedSlackIntegration(db, s);
    installationId = integration.id;
    await db.insert(taskChannels).values({
      taskId: s.taskId,
      provider: "slack",
      kind: "thread",
      logicalKey: "slack:result",
      coordinates: {
        installationId: integration.id,
        channel: "C_CORE_CARD",
        thread_ts: "1700000000.000000",
      },
      accessRevision: integration.accessRevision,
      bindingRevision: binding.bindingRevision,
    });
    await db
      .update(tasks)
      .set({ integrationOriginChannelKey: "slack:result" })
      .where(eq(tasks.id, s.taskId));
    const resultId = ulid();
    attemptId = ulid();
    await db
      .insert(taskResults)
      .values({ id: resultId, projectId: s.projectId, taskId: s.taskId, cycle: 1, number: 1 });
    await db.insert(resultAttempts).values({
      id: attemptId,
      projectId: s.projectId,
      taskId: s.taskId,
      cycle: 1,
      resultId,
      attemptNumber: 1,
      commandId: "core-card-submit",
      summary: "Review this Result",
      requestHash: "0".repeat(64),
      validationRequired: false,
    });
    fake = createFakeSlackClient({ trackPostedMessages: true });
    setSlackRoutingClientFactory(() => fake);
  });
  afterEach(async () => {
    setSlackRoutingClientFactory();
    await destroyTestDatabase(pglite);
    if (originalPublicOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
    else process.env.UNC_PUBLIC_URL = originalPublicOrigin;
  });
  async function pass(reconcile = false) {
    const job = reconcile
      ? createIntegrationOutboxReconcileJob(db)
      : createIntegrationOutboxDispatchJob(db);
    const rows = await job.claim(db, { limit: 20 });
    for (const row of rows) await job.run(row);
    return rows;
  }
  async function projection() {
    const [row] = await db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.attemptId, attemptId));
    if (!row) throw new Error("projection missing");
    return row;
  }
  it("joins exact card completion across another owner's claim and the confirmed-message pre-settlement gap", async () => {
    const posted = Promise.withResolvers<boolean>();
    const releasePost = Promise.withResolvers<boolean>();
    const confirmed = Promise.withResolvers<boolean>();
    const releaseConfirm = Promise.withResolvers<boolean>();
    let running:
      | ReturnType<ReturnType<typeof createIntegrationOutboxDispatchJob>["run"]>
      | undefined;
    const originalConfirm = cardProjections.confirmResultCardProjection;
    const observe = vi
      .spyOn(cardProjections, "confirmResultCardProjection")
      .mockImplementation(async (...args) => {
        await originalConfirm(...args);
        confirmed.resolve(true);
        await releaseConfirm.promise;
      });
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      onPost: async () => {
        posted.resolve(true);
        await releasePost.promise;
      },
    });
    setSlackRoutingClientFactory(() => fake);
    try {
      await bumpResultCards(db, attemptId);
      const baseline = await projection();
      const [channel] = await db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, baseline.channelId));
      if (!channel) throw new Error("exact card channel missing");
      const expected: SlackCardCompletionTarget = {
        projectId: s.projectId,
        taskId: s.taskId,
        attemptId,
        projectionId: baseline.id,
        channelId: baseline.channelId,
        generation: baseline.generation,
        channel: "C_CORE_CARD",
        thread: "1700000000.000000",
        messageTs: null,
      };
      const read = () =>
        readSlackResultCardCompletionEvidence(db, {
          projectId: s.projectId,
          taskId: s.taskId,
          channelIds: [channel.id],
        });
      const messages = async () => {
        const history = await fake.conversationsReplies({
          channel: expected.channel,
          ts: must(expected.thread, "thread"),
          include_all_metadata: true,
        });
        return history.messages.map((message) => {
          if (!message.channel || !message.ts) throw new Error("provider message identity missing");
          const metadata = message.metadata;
          const entities =
            metadata && isJsonObject(metadata) && Array.isArray(metadata.entities)
              ? metadata.entities
              : [];
          const refs = entities.flatMap((entity) =>
            isJsonObject(entity) &&
            entity.external_ref !== undefined &&
            isJsonObject(entity.external_ref) &&
            typeof entity.external_ref.id === "string"
              ? [entity.external_ref.id]
              : [],
          );
          return {
            channel: message.channel,
            ts: message.ts,
            threadTs: message.thread_ts ?? null,
            entity: refs.length === 1 ? { externalRefId: refs[0] ?? null } : null,
          };
        });
      };
      const job = createIntegrationOutboxDispatchJob(db);
      const claims = await job.claim(db, { limit: 20 });
      expect(claims.map((row) => row.id)).toEqual([baseline.createOpId]);
      const claim = must(claims[0], "real owner claim");
      running = job.run(claim);
      await Promise.race([
        posted.promise,
        running.then(() => {
          throw new Error("owner finished before provider gate");
        }),
      ]);
      expect(await pass()).toHaveLength(0);
      const held = await read();
      expect(held).toMatchObject([{ status: "sending", claimPresent: true, messageTs: null }]);
      expect(slackCardCompletion(expected, held, await messages())).toBe("pending");
      releasePost.resolve(true);
      await Promise.race([
        confirmed.promise,
        running.then(() => {
          throw new Error("owner finished before confirmation gate");
        }),
      ]);
      const beforeSettlement = await read();
      expect(beforeSettlement[0]?.messageTs).not.toBeNull();
      expect(beforeSettlement[0]?.status).toBe("sending");
      expect(slackCardCompletion(expected, beforeSettlement, await messages())).toBe("pending");
      releaseConfirm.resolve(true);
      await running;
      observe.mockRestore();
      const complete = await read();
      const delivered = await messages();
      expect(slackCardCompletion(expected, complete, delivered)).toBe("ready");
      const row = must(complete[0], "complete exact ledger");
      expect(row).toMatchObject({
        generation: expected.generation,
        queuedGeneration: expected.generation,
        sentRevision: expected.generation,
        renderOpId: claim.id,
        lastOpId: claim.id,
        createOpId: claim.id,
        outboxId: claim.id,
        status: "sent",
        claimPresent: false,
        reconcileClaimPresent: false,
      });
      expect(row.providerMessageId).toBe(row.messageTs);
      for (const patch of [
        { attemptId: "other" },
        { projectionId: "other" },
        { channelId: "other" },
        { renderOpId: "other" },
        { outboxId: "other" },
        { outboxTaskId: "other" },
        { outboxProjectId: "other" },
        { outboxChannelId: "other" },
        { renderProjectionId: "other" },
        { renderGeneration: expected.generation + 1 },
        { generation: expected.generation + 1 },
        { sentRevision: expected.generation - 1 },
        { providerMessageId: "other" },
        { createOpId: "other" },
        { claimPresent: true },
        { reconcileClaimPresent: true },
        { failureCode: "failed" },
      ])
        expect(slackCardCompletion(expected, [{ ...row, ...patch }], delivered)).toBe("invalid");
      expect(slackCardCompletion(expected, [{ ...row, status: "failed" }], delivered)).toBe(
        "failed",
      );
      expect(slackCardCompletion(expected, [{ ...row, status: "unconfirmed" }], delivered)).toBe(
        "ambiguous",
      );
      const deferred = { ...row, status: "pending", dueAt: new Date(), dependsOnOpId: claim.id };
      expect(slackCardCompletion(expected, [deferred], delivered)).toBe("pending");
      expect(slackCardCompletion(expected, [row, row], delivered)).toBe("invalid");
      expect(
        slackCardCompletion(
          expected,
          complete,
          delivered.map((message) => ({ ...message, ts: "other" })),
        ),
      ).toBe("invalid");
      expect(slackCardCompletion(expected, complete, [])).toBe("pending");
      // A real subsequent generation updates the same confirmed message, not a second create.
      await bumpResultCards(db, attemptId);
      await pass();
      const updated = await read();
      expect(updated[0]?.createOpId).toBe(row.createOpId);
      expect(updated[0]?.renderOpId).not.toBe(row.renderOpId);
      expect(
        slackCardCompletion(
          { ...expected, generation: expected.generation + 1, messageTs: row.messageTs },
          updated,
          await messages(),
        ),
      ).toBe("ready");
      expect(slackCardCompletion(expected, updated, await messages())).toBe("invalid");
    } finally {
      releasePost.resolve(true);
      releaseConfirm.resolve(true);
      try {
        await running;
      } finally {
        observe.mockRestore();
      }
    }
  });

  it("defers a held old Slack generation without charging or ambiguity and retries the current generation", async () => {
    const integration = must(
      (
        await db
          .select()
          .from(accountIntegrations)
          .where(eq(accountIntegrations.accountId, s.accountId))
      )[0],
      "installation",
    );
    const held = must(
      await slackStorage.loadSlackAccountIntegration(db, integration.id),
      "held installation",
    );
    await db
      .update(accountIntegrations)
      .set({ accessRevision: integration.accessRevision + 1 })
      .where(eq(accountIntegrations.id, integration.id));
    await db
      .update(taskChannels)
      .set({ accessRevision: integration.accessRevision + 1 })
      .where(eq(taskChannels.taskId, s.taskId));
    await bumpResultCards(db, attemptId);
    const read = vi.spyOn(slackStorage, "loadSlackAccountIntegration").mockResolvedValue(held);
    try {
      await pass();
    } finally {
      read.mockRestore();
    }
    const card = await projection();
    const opId = must(card.createOpId, "create op");
    const pending = must(
      (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, opId)))[0],
      "deferred operation",
    );
    expect(pending).toMatchObject({
      status: "pending",
      attempts: 0,
      retryFirstFailedAt: null,
      reconcileFirstFailedAt: null,
      claimToken: null,
    });
    expect(pending.dueAt).not.toBeNull();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
    expect(await db.select().from(externalFailureCauses)).toEqual([]);
    const job = createIntegrationOutboxDispatchJob(db);
    const claims = await job.claim(db, {
      limit: 20,
      now: new Date(must(pending.dueAt, "retry due").getTime() + 1),
    });
    for (const claim of claims) await job.run(claim);
    expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
    expect(
      (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, opId)))[0],
    ).toMatchObject({ status: "sent", attempts: 1, retryFirstFailedAt: null });
  });

  it("creates one rich Work Object, updates immutable generations in place and deletes", async () => {
    await bumpResultCards(db, attemptId);
    await pass();
    const first = await projection();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
    expect(fake.callsTo("chat.postMessage")[0]?.args).toMatchObject({
      text: "",
      entities: [{ external_ref: { id: first.id } }],
      metadata: { event_type: "unc_outbox", event_payload: { generation: "1" } },
    });
    const [create] = await db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, must(first.createOpId, "create op missing")));
    const [snapshot] = await db
      .select()
      .from(slackResultCardRenders)
      .where(eq(slackResultCardRenders.opId, must(create, "create op missing").id));
    await db
      .update(resultAttempts)
      .set({ summary: "Updated Result", state: "accepted" })
      .where(eq(resultAttempts.id, attemptId));
    await bumpResultCards(db, attemptId);
    await pass();
    const second = await projection();
    expect(second.messageTs).toBe(first.messageTs);
    expect(fake.callsTo("chat.update")).toHaveLength(1);
    expect(fake.callsTo("chat.update")[0]?.args).toMatchObject({
      ts: first.messageTs,
      text: "",
      entities: [{ entity_payload: { fields: { status: { value: "Accepted" } } } }],
      metadata: {
        event_payload: {
          marker: must(create, "create op missing").idempotencyKey,
          generation: String(second.generation),
        },
      },
    });
    const update = must(
      (await db.select().from(integrationOutbox)).find(
        (operation) =>
          operation.op === "update" &&
          operation.idempotencyKey === `slack-result-card:${first.id}:${String(second.generation)}`,
      ),
      "update op missing",
    );
    // The card's text is empty; the payload keeps the raw title for a write without its render.
    expect(update.payload).toMatchObject({
      op: "update",
      text: must(snapshot, "render missing").content?.entity.entity_payload.attributes.title.text,
    });
    expect(
      (
        await db
          .select()
          .from(slackResultCardRenders)
          .where(eq(slackResultCardRenders.opId, must(create, "create op missing").id))
      )[0],
    ).toEqual(snapshot);
    await requestResultCardDeletion(db, attemptId);
    await pass();
    expect(fake.callsTo("chat.delete")).toHaveLength(1);
    expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
    const generations = (await db.select().from(integrationOutbox)).filter((operation) =>
      operation.idempotencyKey.startsWith(`slack-result-card:${first.id}:`),
    );
    expect(generations.map((operation) => operation.op).sort()).toEqual([
      "delete",
      "result_card",
      "update",
    ]);
    expect(generations.every((operation) => operation.payload.automaticResult === true)).toBe(true);
  });
  describe("Slack write warnings", () => {
    const RAW = "[WARN] App does not support rich preview type slack#/entities/task";
    async function renderFor(opId: string) {
      const [row] = await db
        .select()
        .from(slackResultCardRenders)
        .where(eq(slackResultCardRenders.opId, opId));
      return must(row, "render missing");
    }
    async function bumpGeneration(summary: string) {
      await db.update(resultAttempts).set({ summary }).where(eq(resultAttempts.id, attemptId));
      await bumpResultCards(db, attemptId);
    }
    function loggedCalls(warn: { mock: { calls: JsonValue[][] } }) {
      return warn.mock.calls.filter(([label]) => label === "[slack-work-object] write warnings");
    }

    it("logs codes and keeps the newest observation through clean updates and outbox compaction", async () => {
      fake = createFakeSlackClient({ trackPostedMessages: true, postWarnings: [[RAW]] });
      const warn = vi.spyOn(console, "warn");
      await bumpResultCards(db, attemptId);
      await pass();
      const created = await projection();
      expect(created.providerWarnings).toEqual(["rich_preview_type_unsupported"]);
      expect(await cardProjections.latestResultCardObservation(db, installationId)).toEqual({
        status: "warned",
        at: created.providerObservedAt,
        warnings: ["rich_preview_type_unsupported"],
      });
      expect(created.providerObservedGeneration).toBe(1);
      expect(created.providerObservedAt).toBeInstanceOf(Date);
      const createOp = must(created.createOpId, "create op missing");
      expect((await renderFor(createOp)).providerWarnings).toEqual([
        "rich_preview_type_unsupported",
      ]);
      expect(loggedCalls(warn)).toEqual([
        [
          "[slack-work-object] write warnings",
          {
            surface: "result_card",
            method: "chat.postMessage",
            opId: createOp,
            projectionId: created.id,
            warnings: ["rich_preview_type_unsupported"],
            rawWarnings: [RAW],
          },
        ],
      ]);

      await bumpGeneration("Clean update");
      await pass();
      const updated = await projection();
      expect(updated.providerWarnings).toEqual([]);
      expect(updated.providerObservedGeneration).toBe(2);
      const updateOp = must(updated.lastOpId, "update op missing");
      expect((await renderFor(updateOp)).providerWarnings).toEqual([]);
      expect((await renderFor(createOp)).providerWarnings).toEqual([
        "rich_preview_type_unsupported",
      ]);

      expect(await cardProjections.latestResultCardObservation(db, installationId)).toEqual({
        status: "clean",
        at: updated.providerObservedAt,
      });
      expect(await cardProjections.latestResultCardObservation(db, "other-installation")).toEqual({
        status: "none_observed",
      });
      await pruneIntegrationOutbox(db, { now: new Date(Date.now() + 400 * 86_400_000) });
      expect(
        await db
          .select()
          .from(slackResultCardRenders)
          .where(eq(slackResultCardRenders.opId, updateOp)),
      ).toEqual([]);
      expect((await projection()).providerWarnings).toEqual([]);
      const stored = JSON.stringify(await db.select().from(slackResultCardProjections));
      expect(stored).not.toContain("[WARN]");
      warn.mockRestore();
    });

    it("records an update replayed by reconcile", async () => {
      fake = createFakeSlackClient({
        trackPostedMessages: true,
        updateOutcomes: [{ kind: "applied_then_timeout" }],
        updateWarnings: [[], ["something else"]],
      });
      await bumpResultCards(db, attemptId);
      await pass();
      await bumpGeneration("Uncertain update");
      await pass();
      const updateOp = must((await projection()).lastOpId, "update op missing");
      expect((await projection()).providerObservedGeneration).toBe(1);
      await db
        .update(integrationOutbox)
        .set({ dueAt: new Date(0) })
        .where(eq(integrationOutbox.id, updateOp));
      await pass(true);
      expect(fake.callsTo("chat.update")).toHaveLength(2);
      const card = await projection();
      expect(card.providerWarnings).toEqual(["provider_warning"]);
      expect(card.providerObservedGeneration).toBe(2);
      expect((await renderFor(updateOp)).providerWarnings).toEqual(["provider_warning"]);
    });

    it("runs the Results invalidation only after settlement and only when codes change", async () => {
      fake = createFakeSlackClient({ trackPostedMessages: true, postWarnings: [[RAW]] });
      const started = Promise.withResolvers<boolean>();
      const release = Promise.withResolvers<boolean>();
      const original = userSignals.publishTaskEntitySources;
      const publish = vi
        .spyOn(userSignals, "publishTaskEntitySources")
        .mockImplementation(async (...args) => {
          const [, targets] = args;
          if (
            targets.some((t) =>
              t.sources.includes("slack_result_card_projections.provider_warnings"),
            )
          ) {
            started.resolve(true);
            await release.promise;
          }
          await original(...args);
        });
      await bumpResultCards(db, attemptId);
      const job = createIntegrationOutboxDispatchJob(db);
      const [row] = await job.claim(db, { limit: 20 });
      const running = job.run(must(row, "create op not claimed"));
      await started.promise;
      const card = await projection();
      const [create] = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, must(card.createOpId, "create op missing")));
      expect(create?.status).toBe("sent");
      expect(card.messageTs).not.toBeNull();
      expect(card.providerWarnings).toEqual(["rich_preview_type_unsupported"]);
      release.resolve(true);
      await running;
      const invalidations = () =>
        publish.mock.calls.filter(([, targets]) =>
          targets.some((t) =>
            t.sources.includes("slack_result_card_projections.provider_warnings"),
          ),
        );
      expect(invalidations()).toEqual([
        [
          expect.anything(),
          [{ taskId: s.taskId, sources: ["slack_result_card_projections.provider_warnings"] }],
        ],
      ]);
      // Same codes again: stored, but no invalidation.
      fake = createFakeSlackClient({ trackPostedMessages: true, updateWarnings: [[RAW]] });
      await bumpGeneration("Same warning");
      await pass();
      expect((await projection()).providerObservedGeneration).toBe(2);
      expect(invalidations()).toHaveLength(1);
      publish.mockRestore();
    });

    it("invalidates a warm Result slice on warning transitions with no other task write", async () => {
      fake = createFakeSlackClient({
        trackPostedMessages: true,
        updateWarnings: [[RAW], []],
      });
      await bumpResultCards(db, attemptId);
      await pass();
      const boundary = userSignals.productionTaskEntityMutationBoundary(db);
      await boundary.settleFill(
        db.transaction((tx) => boundary.fillInTransaction(tx, s.taskId)),
        s.taskId,
      );
      const slice = async () => {
        const [task] = await db
          .select({ version: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, s.taskId));
        const views = await loadTaskResultViews(db, s.taskId, { userId: s.userId });
        return {
          version: must(task, "task missing").version,
          warnings: views.currentResult?.attempts.find((a) => a.id === attemptId)
            ?.slackCardWarnings,
        };
      };
      const frames = vi.spyOn(entityPublication, "publishTaskEntityMutationFrame");
      const resultFrames = () =>
        frames.mock.calls.filter(
          ([, frame]) => "lazySlices" in frame && frame.lazySlices?.includes("results") === true,
        );
      for (const expected of [["rich_preview_type_unsupported"], []]) {
        const before = await slice();
        await bumpGeneration(`Generation for ${String(expected.length)}`);
        frames.mockClear();
        await pass();
        const [frame] = resultFrames();
        expect(resultFrames()).toHaveLength(1);
        expect(frame?.[1]).toMatchObject({ lazySlices: ["results"] });
        const after = await slice();
        expect(after.version).toBeGreaterThan(must(before.version, "version missing"));
        expect(after.warnings).toEqual(expected);
      }
      frames.mockRestore();
    });

    it("keeps delivery settled when recording or its invalidation fails", async () => {
      fake = createFakeSlackClient({ trackPostedMessages: true, postWarnings: [[RAW]] });
      const record = vi
        .spyOn(cardProjections, "recordResultCardObservation")
        .mockRejectedValueOnce(new Error("db down"));
      await bumpResultCards(db, attemptId);
      await pass();
      const card = await projection();
      const [create] = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, must(card.createOpId, "create op missing")));
      expect(create?.status).toBe("sent");
      expect(card.messageTs).not.toBeNull();
      expect(card.providerWarnings).toBeNull();
      record.mockRestore();

      const publish = vi
        .spyOn(userSignals, "publishTaskEntitySources")
        .mockRejectedValueOnce(new Error("publish failed"));
      fake = createFakeSlackClient({ trackPostedMessages: true, updateWarnings: [[RAW]] });
      await bumpGeneration("Warned update");
      await pass();
      const updated = await projection();
      const [update] = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, must(updated.lastOpId, "update op missing")));
      expect(update?.status).toBe("sent");
      expect(updated.providerWarnings).toEqual(["rich_preview_type_unsupported"]);
      expect(fake.callsTo("chat.update")).toHaveLength(1);
      expect(await pass(true)).toHaveLength(0);
      publish.mockRestore();
    });

    it("keeps a warning Slack returned when confirmation fails and reconcile recovers the post", async () => {
      fake = createFakeSlackClient({ trackPostedMessages: true, postWarnings: [[RAW]] });
      const warn = vi.spyOn(console, "warn");
      const confirm = vi
        .spyOn(cardProjections, "confirmResultCardProjection")
        .mockRejectedValueOnce(new Error("confirm failed"));
      await bumpResultCards(db, attemptId);
      await pass();
      expect(loggedCalls(warn)).toHaveLength(1);
      const card = await projection();
      const createOp = must(card.createOpId, "create op missing");
      expect(card.messageTs).toBeNull();
      expect(card.providerWarnings).toEqual(["rich_preview_type_unsupported"]);
      expect((await renderFor(createOp)).providerWarnings).toEqual([
        "rich_preview_type_unsupported",
      ]);
      confirm.mockRestore();
      await db
        .update(integrationOutbox)
        .set({ dueAt: new Date(0) })
        .where(eq(integrationOutbox.id, createOp));
      await pass(true);
      const recovered = await projection();
      const [create] = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, createOp));
      expect(create?.status).toBe("sent");
      expect(recovered.messageTs).not.toBeNull();
      expect(recovered.providerWarnings).toEqual(["rich_preview_type_unsupported"]);
      expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
      warn.mockRestore();
    });

    it("never lets a late older generation overwrite a newer observation", async () => {
      await bumpResultCards(db, attemptId);
      await pass();
      await bumpGeneration("Second");
      await pass();
      const card = await projection();
      const createOp = must(card.createOpId, "create op missing");
      const updateOp = must(card.lastOpId, "update op missing");
      await db
        .update(slackResultCardProjections)
        .set({ providerWarnings: null, providerObservedGeneration: null, providerObservedAt: null })
        .where(eq(slackResultCardProjections.id, card.id));
      expect(
        await cardProjections.recordResultCardObservation(
          db,
          { opId: updateOp, projectionId: card.id, generation: 2 },
          [],
        ),
      ).toEqual({ taskId: s.taskId, changed: false });
      const newer = await projection();
      expect(
        await cardProjections.recordResultCardObservation(
          db,
          { opId: createOp, projectionId: card.id, generation: 1 },
          ["rich_preview_type_unsupported"],
        ),
      ).toEqual({ taskId: s.taskId, changed: false });
      const after = await projection();
      expect(after.providerWarnings).toEqual([]);
      expect(after.providerObservedGeneration).toBe(2);
      expect(after.providerObservedAt).toEqual(newer.providerObservedAt);
      expect((await renderFor(createOp)).providerWarnings).toEqual([
        "rich_preview_type_unsupported",
      ]);
    });
  });
  it("reconciles an ambiguous create by its preserved marker before updating the newest generation", async () => {
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      postOutcomes: [{ kind: "applied_then_timeout" }],
    });
    await bumpResultCards(db, attemptId);
    await pass();
    const first = await projection();
    expect(first.messageTs).toBeNull();
    const [create] = await db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, must(first.createOpId, "create op missing")));
    expect(create?.status).toBe("unconfirmed");
    await db
      .update(resultAttempts)
      .set({ summary: "New generation after uncertain create" })
      .where(eq(resultAttempts.id, attemptId));
    await bumpResultCards(db, attemptId);
    expect((await projection()).generation).toBe(2);
    expect(await pass()).toHaveLength(0);
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, must(create, "create op missing").id));
    await pass(true);
    await pass();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
    expect(fake.callsTo("chat.update")).toHaveLength(1);
    expect(fake.callsTo("chat.update")[0]?.args).toMatchObject({
      metadata: {
        event_payload: {
          marker: must(create, "create op missing").idempotencyKey,
          generation: "2",
        },
      },
    });
    expect((await projection()).messageTs).not.toBeNull();
  });
  it("suppresses a definitely unsent create when its attempt is invalidated", async () => {
    await bumpResultCards(db, attemptId);
    await requestResultCardDeletion(db, attemptId);
    await pass();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
    const card = await projection();
    const [create] = await db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, must(card.createOpId, "create op missing")));
    expect(create?.status).toBe("superseded");
    expect(card.desiredDeleted).toBe(true);
  });
  it("coalesces committed document publication demands without a postcommit nudge", async () => {
    const fixture = await seedSlackReviewFixture(db, {});
    fake = fixture.coreFake;
    const token = await mintReviewToken(db, fixture);
    const prepared = await actWithSlackReviewPublicationCapability(db, token, {
      action: "prepare",
      provider: "slack",
      requestNonce: "projection-demand-opening",
    });
    if (!("choices" in prepared) || !prepared.choices[0])
      throw new Error("publication choice missing");
    await decideWithSlackReviewCapability(db, token, {
      decision: "accept_and_publish",
      commandId: "publish-demand",
      documentPublication: prepared.choices[0].documentPublication,
    });
    await runResultCardProjectionRefreshBatch(db);
    for (let i = 0; i < 3; i += 1) await pass();
    const [before] = await db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, fixture.card.id));
    const postCount = fake.callsTo("chat.postMessage").length;
    const [proposal] = await db
      .select()
      .from(resultItems)
      .where(
        and(
          eq(resultItems.attemptId, fixture.submitted.attemptId),
          eq(resultItems.registeredType, "document_proposal"),
        ),
      );
    if (!before?.messageTs || !proposal?.documentId)
      throw new Error("published projection fixture missing");
    await db.transaction(async (tx) => {
      await bumpPublishedResultCardsForDocument(tx, must(proposal.documentId, "document missing"));
      await bumpPublishedResultCardsForDocument(tx, must(proposal.documentId, "document missing"));
    });
    const read = async () =>
      (
        await db
          .select()
          .from(slackResultCardProjections)
          .where(eq(slackResultCardProjections.id, before.id))
      )[0];
    expect(await read()).toMatchObject({ generation: before.generation, refreshRequested: true });
    // Simulate losing every accelerator after the publication transaction commits.
    await runResultCardProjectionRefreshBatch(db);
    await runResultCardProjectionRefreshBatch(db);
    expect(await read()).toMatchObject({
      generation: before.generation + 1,
      refreshRequested: false,
    });
    const ops = await db
      .select()
      .from(slackResultCardRenders)
      .where(
        and(
          eq(slackResultCardRenders.projectionId, before.id),
          eq(slackResultCardRenders.generation, before.generation + 1),
        ),
      );
    expect(ops).toHaveLength(1);
    await pass();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(postCount);
  });
  it("rolls projection and outbox arming back with the owning lifecycle transaction", async () => {
    await expect(
      db.transaction(async (tx) => {
        await bumpResultCards(tx, attemptId);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await db.select().from(slackResultCardProjections)).toEqual([]);
    expect(await db.select().from(integrationOutbox)).toEqual([]);
  });
  it("refuses a channel closed before dispatch without Slack I/O", async () => {
    await bumpResultCards(db, attemptId);
    await db
      .update(taskChannels)
      .set({ status: "closed" })
      .where(eq(taskChannels.taskId, s.taskId));
    await pass();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(0);
  });
  it("deletes a late confirmed create when invalidation commits during provider I/O", async () => {
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      afterPostMessage: async () => {
        await requestResultCardDeletion(db, attemptId);
      },
    });
    await bumpResultCards(db, attemptId);
    await pass();
    await pass();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
    expect(fake.callsTo("chat.delete")).toHaveLength(1);
  });
  it("reconciles an invalidated ambiguous create only to delete its proven message", async () => {
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      postOutcomes: [{ kind: "applied_then_timeout" }],
    });
    await bumpResultCards(db, attemptId);
    await pass();
    await requestResultCardDeletion(db, attemptId);
    const card = await projection();
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, must(card.createOpId, "create missing")));
    await pass(true);
    await pass();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
    expect(fake.callsTo("chat.update")).toHaveLength(0);
    expect(fake.callsTo("chat.delete")).toHaveLength(1);
  });
  it("never reposts an ambiguous create whose read-back lost its marker", async () => {
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      stripReplyMetadata: true,
      postOutcomes: [{ kind: "applied_then_timeout" }],
    });
    await bumpResultCards(db, attemptId);
    await pass();
    const card = await projection();
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, must(card.createOpId, "create missing")));
    await pass(true);
    await pass();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
    expect((await projection()).messageTs).toBeNull();
  });
  describe("Slack message metadata cap", () => {
    async function storedCard(ts: string | null) {
      const history = await fake.conversationsReplies({
        channel: "C_CORE_CARD",
        ts: "1700000000.000000",
        include_all_metadata: true,
      });
      return must(
        history.messages.find((message) => message.ts === ts),
        "card message missing",
      );
    }

    it("delivers a card with a long emoji summary with its entity", async () => {
      await db
        .update(resultAttempts)
        .set({ summary: "🙂".repeat(3000) })
        .where(eq(resultAttempts.id, attemptId));
      await bumpResultCards(db, attemptId);
      await pass();
      const card = await projection();
      const [render] = await db
        .select()
        .from(slackResultCardRenders)
        .where(eq(slackResultCardRenders.opId, must(card.createOpId, "create op missing")));
      const entity = must(render?.content, "render content missing").entity;
      expect(Buffer.byteLength(JSON.stringify(entity))).toBeLessThanOrEqual(
        WORK_OBJECT_ENTITY_MAX_BYTES,
      );
      const stored = await storedCard(card.messageTs);
      expect(stored.metadata).toMatchObject({
        event_type: "unc_outbox",
        entities: [{ external_ref: { id: card.id } }],
      });
    });

    it("fits a render persisted before the cap at send, keeping its marker and actions", async () => {
      await bumpResultCards(db, attemptId);
      const queued = await projection();
      const createOpId = must(queued.createOpId, "create op missing");
      const [render] = await db
        .select()
        .from(slackResultCardRenders)
        .where(eq(slackResultCardRenders.opId, createOpId));
      const content = must(render?.content, "render content missing");
      const fields = content.entity.entity_payload.fields ?? {};
      const oversized = {
        ...content,
        entity: {
          ...content.entity,
          entity_payload: {
            ...content.entity.entity_payload,
            fields: { ...fields, description: { value: "漢".repeat(3000), format: "markdown" } },
          },
        },
      };
      await db
        .update(slackResultCardRenders)
        .set({ content: oversized })
        .where(eq(slackResultCardRenders.opId, createOpId));
      await pass();
      const card = await projection();
      const [create] = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.id, createOpId));
      const stored = await storedCard(card.messageTs);
      const metadata = stored.metadata;
      if (!metadata || !isJsonObject(metadata) || !Array.isArray(metadata.entities)) {
        throw new Error("card metadata missing");
      }
      expect(metadata.event_payload).toMatchObject({
        marker: must(create, "create op missing").idempotencyKey,
      });
      const [entity] = metadata.entities;
      expect(entity).toMatchObject({
        external_ref: content.entity.external_ref,
        entity_payload: { actions: content.entity.entity_payload.actions ?? {} },
      });
      expect(Buffer.byteLength(JSON.stringify(metadata))).toBeLessThanOrEqual(
        SLACK_MESSAGE_METADATA_MAX_BYTES,
      );
    });

    it("models Slack dropping oversized metadata: an empty post fails, an update stores a blank", async () => {
      const entity = {
        entity_type: "slack#/entities/task",
        url: "https://unc.example/t",
        external_ref: { id: "01CARD" },
        entity_payload: { attributes: { title: { text: "x".repeat(5000) } } },
      };
      await expect(
        fake.chatPostMessage({ channel: "C_CORE_CARD", text: "", entities: [entity] }),
      ).rejects.toMatchObject({ code: "provider_rejected" });
      const posted = await fake.chatPostMessage({
        channel: "C_CORE_CARD",
        thread_ts: "1700000000.000000",
        text: "Fallback",
        entities: [entity],
      });
      expect(posted.warnings?.[0]).toBe("metadata_too_large");
      expect((await storedCard(posted.ts)).metadata).toBeUndefined();
      const updated = await fake.chatUpdate({
        channel: "C_CORE_CARD",
        ts: posted.ts,
        text: "",
        entities: [entity],
        metadata: { event_type: "unc_outbox", event_payload: { marker: "m" } },
      });
      expect(updated.warnings?.[0]).toBe("metadata_too_large");
      const blank = await storedCard(posted.ts);
      expect(blank.metadata).toBeUndefined();
      expect(blank.blocks).toEqual([]);
      expect(blank.text).toBe("");
    });
  });

  it("replays an ambiguous update with its render's disclosure context block", async () => {
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      updateOutcomes: [{ kind: "applied_then_timeout" }],
    });
    await bumpResultCards(db, attemptId);
    await pass();
    await db
      .update(resultAttempts)
      .set({ summary: "Second" })
      .where(eq(resultAttempts.id, attemptId));
    await bumpResultCards(db, attemptId);
    await pass();
    const ambiguous = await projection();
    const opId = must(ambiguous.lastOpId, "update missing");
    const [render] = await db
      .select()
      .from(slackResultCardRenders)
      .where(eq(slackResultCardRenders.opId, opId));
    const blocks = [{ type: "context", elements: [{ type: "mrkdwn", text: "Not shared" }] }];
    await db
      .update(slackResultCardRenders)
      .set({ content: { ...must(render?.content, "render content missing"), blocks } })
      .where(eq(slackResultCardRenders.opId, opId));
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, opId));
    await pass(true);
    const updates = fake.callsTo("chat.update");
    expect(updates).toHaveLength(2);
    expect(updates.at(-1)?.args).toMatchObject({ ts: ambiguous.messageTs, blocks });
  });

  it("preserves the create marker while reconciling an ambiguous update before the newest update", async () => {
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      updateOutcomes: [{ kind: "applied_then_timeout" }],
    });
    await bumpResultCards(db, attemptId);
    await pass();
    await db
      .update(resultAttempts)
      .set({ summary: "Second" })
      .where(eq(resultAttempts.id, attemptId));
    await bumpResultCards(db, attemptId);
    await pass();
    const ambiguous = await projection();
    await db
      .update(resultAttempts)
      .set({ summary: "Third" })
      .where(eq(resultAttempts.id, attemptId));
    await bumpResultCards(db, attemptId);
    await pass();
    expect(fake.callsTo("chat.update")).toHaveLength(1);
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, must(ambiguous.lastOpId, "update missing")));
    await pass(true);
    const newest = await projection();
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.id, must(newest.lastOpId, "newest missing")));
    await pass();
    const updates = fake.callsTo("chat.update");
    expect(updates).toHaveLength(3);
    expect(updates.at(-1)?.args).toMatchObject({
      metadata: { event_payload: { generation: "3" } },
    });
    expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
  });
  it.each(["origin", "disclosure", "cleanup"] as const)(
    "handles permanent failure of a real %s Result projection generation",
    async (kind) => {
      await installLegacyTaskStatusPreset(db, s.taskId, "running");
      await db
        .update(resultAttempts)
        .set({ validationStanding: "running" })
        .where(eq(resultAttempts.id, attemptId));
      fake = createFakeSlackClient({
        trackPostedMessages: true,
        updateOutcomes: [{ kind: "http_error", status: 403 }],
        deleteOutcomes: [{ kind: "http_error", status: 403 }],
      });
      if (kind === "disclosure") {
        const destination = must(
          (await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId)))[0],
          "origin destination missing",
        );
        const source = must(
          (
            await db
              .insert(taskChannels)
              .values({
                taskId: s.taskId,
                provider: "private-fixture",
                kind: "thread",
                logicalKey: "slack:private-share-source",
                coordinates: {},
                privacy: "private",
                ownerUserId: s.userId,
                side: true,
                result: false,
              })
              .returning()
          )[0],
          "share source missing",
        );
        // A private non-Slack origin isolates the disclosed destination's provider generation.
        await db.transaction(async (tx) => {
          await tx
            .update(tasks)
            .set({ integrationOriginChannelKey: source.logicalKey })
            .where(eq(tasks.id, s.taskId));
          const grant = await createDisclosureGrant(tx, {
            taskId: s.taskId,
            ownerUserId: s.userId,
            sourceChannelId: source.id,
            generation: 1,
            purpose: "result",
            target: { kind: "result_attempt", id: attemptId, revision: "1" },
            coveredEntities: [],
            destinationChannelIds: [destination.id],
            idempotencyKey: "origin-destination-explicit-share",
          });
          await createDisclosedResultCardProjections(tx, grant);
        });
      }
      await bumpResultCards(db, attemptId);
      await pass();
      const first = await projection();
      expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
      expect(first.messageTs).not.toBeNull();
      expect(first.purpose).toBe(kind === "disclosure" ? "disclosure" : "automatic");
      if (kind === "cleanup") await requestResultCardDeletion(db, attemptId);
      else {
        await db
          .update(resultAttempts)
          .set({ validationStanding: null })
          .where(eq(resultAttempts.id, attemptId));
        await bumpResultCards(db, attemptId);
      }
      const next = await projection();
      expect(next.generation).toBeGreaterThan(first.generation);
      const opId = must(next.lastOpId, "next generation missing");
      const operation = must(
        (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, opId)))[0],
        "next operation missing",
      );
      expect(operation).toMatchObject({
        op: kind === "cleanup" ? "delete" : "update",
        payload: { automaticResult: true, providerMessageId: first.messageTs },
        actor: { kind: "system" },
        taskCycle: 1,
      });
      expect(operation.disclosureGrantId !== null).toBe(kind === "disclosure");
      await pass();
      expect(fake.callsTo(kind === "cleanup" ? "chat.delete" : "chat.update")).toHaveLength(1);
      expect(
        (await db.select().from(integrationOutbox).where(eq(integrationOutbox.id, opId)))[0]
          ?.status,
      ).toBe("failed");
      expect(await db.select().from(integrationDeliveryFailures)).toMatchObject([
        {
          outboxId: opId,
          class: kind === "origin" ? "origin_result" : "system",
        },
      ]);
      const job = createIntegrationDeliveryFailuresJob(db);
      for (const claim of await job.claim(db, { limit: 20 })) await job.run(claim);
      const journal = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(
        journal.filter((event) => event.eventType === "TaskChannelDeliveryFailed"),
      ).toHaveLength(1);
      expect(
        journal.filter(
          (event) =>
            event.payload.type === "TaskFailed" &&
            event.payload.failureReason === "channel_delivery_failed",
        ),
      ).toHaveLength(kind === "origin" ? 1 : 0);
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.phase,
      ).toBe(kind === "origin" ? "closed" : "execute");
    },
  );

  it("keeps a retryable rejection on the same immutable render generation", async () => {
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      postOutcomes: [{ kind: "http_error", status: 429, retryAfterMs: 1000 }],
    });
    await bumpResultCards(db, attemptId);
    await pass();
    const card = await projection();
    const [op] = await db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.id, must(card.createOpId, "create missing")));
    expect(op?.status).toBe("pending");
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0), retryAfter: null })
      .where(eq(integrationOutbox.id, must(card.createOpId, "create missing")));
    await pass();
    expect(fake.callsTo("chat.postMessage")).toHaveLength(2);
    expect((await projection()).generation).toBe(card.generation);
  });

  it("does not create a pending checked channel root for terminal progress without a Result", async () => {
    const origin = must(
      (await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId)))[0],
      "origin missing",
    );
    const pendingId = crypto.randomUUID();
    const coordinates: JsonObject = { ...origin.coordinates, channel: "C_PENDING_RESULT" };
    delete coordinates.thread_ts;
    await db.insert(taskChannels).values({
      ...origin,
      id: pendingId,
      kind: "channel",
      status: "pending",
      logicalKey: "slack:pending-checked-result",
      result: true,
      coordinates,
    });
    const task = must(
      (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0],
      "task missing",
    );
    await db.transaction((tx) =>
      armChannelTerminalResult(
        tx,
        task,
        "close-without-result",
        { status: "completed", summary: "Closed" },
        { hasResult: false },
      ),
    );
    expect(
      await db.select().from(integrationOutbox).where(eq(integrationOutbox.channelId, pendingId)),
    ).toEqual([]);
    await pass();
    expect(fake.callsTo("chat.postMessage")).toEqual([]);
  });

  async function preparePendingResultDestination() {
    const [origin] = await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId));
    const pending = must(origin, "origin missing");
    const coordinates = { ...pending.coordinates };
    delete coordinates.thread_ts;
    await db
      .update(tasks)
      .set({ integrationOriginChannelKey: "different-origin" })
      .where(eq(tasks.id, s.taskId));
    const installationId = pending.coordinates.installationId;
    if (typeof installationId !== "string") throw new Error("installation missing");
    const target = {
      connection: {
        accountId: s.accountId,
        provider: "slack" as const,
        connectionKey: installationId,
      },
      projectId: s.projectId,
      createdBy: s.userId,
    };
    await db.transaction(async (tx) => {
      await prepareLoopSeed(tx, target);
      await seedLoops(tx, target);
    });
    const loop = must(
      (
        await db
          .select()
          .from(projectLoops)
          .where(eq(projectLoops.systemKey, `slack:${installationId}:mention`))
      )[0],
      "loop missing",
    );
    await db
      .update(taskChannels)
      .set({
        loopRevisionId: loop.currentRevisionId,
        kind: "channel",
        status: "pending",
        result: true,
        coordinates,
      })
      .where(eq(taskChannels.id, pending.id));
    return pending;
  }

  async function passDue(reconcile = false) {
    await db
      .update(integrationOutbox)
      .set({ dueAt: new Date(0) })
      .where(eq(integrationOutbox.status, "pending"));
    return pass(reconcile);
  }
  async function projectionFor(id: string) {
    return must(
      (
        await db
          .select()
          .from(slackResultCardProjections)
          .where(eq(slackResultCardProjections.attemptId, id))
      )[0],
      "projection missing",
    );
  }
  async function channelRoot(channelId: string) {
    return must(
      (
        await db
          .select()
          .from(integrationOutbox)
          .where(
            and(
              eq(integrationOutbox.channelId, channelId),
              eq(integrationOutbox.op, "create_root"),
            ),
          )
      )[0],
      "root missing",
    );
  }
  async function outboxRow(id: string | null) {
    return must(
      (
        await db
          .select()
          .from(integrationOutbox)
          .where(eq(integrationOutbox.id, must(id, "op id")))
      )[0],
      "operation missing",
    );
  }
  async function failureRows() {
    return (await db.select().from(integrationDeliveryFailures)).map((row) => ({
      outboxId: row.outboxId,
      class: row.class,
    }));
  }
  async function runDeliveryFailures() {
    const job = createIntegrationDeliveryFailuresJob(db);
    for (const claim of await job.claim(db, { limit: 20 })) await job.run(claim);
  }
  async function taskPhase() {
    return (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.phase;
  }
  async function deliveryFailedOutboxIds() {
    return (await db.select().from(events).where(eq(events.taskId, s.taskId))).flatMap((event) =>
      event.payload.type === "TaskChannelDeliveryFailed" ? [event.payload.outboxId] : [],
    );
  }
  async function submitSecondAttempt() {
    const first = must(
      (await db.select().from(resultAttempts).where(eq(resultAttempts.id, attemptId)))[0],
      "first attempt missing",
    );
    const second = ulid();
    await db
      .update(resultAttempts)
      .set({ state: "invalidated" })
      .where(eq(resultAttempts.id, attemptId));
    await db.insert(resultAttempts).values({
      id: second,
      projectId: s.projectId,
      taskId: s.taskId,
      cycle: 1,
      resultId: first.resultId,
      attemptNumber: 2,
      commandId: "core-card-resubmit",
      summary: "Review the resubmitted Result",
      requestHash: "1".repeat(64),
      validationRequired: false,
    });
    await db
      .update(taskResults)
      .set({ currentAttemptId: second })
      .where(eq(taskResults.id, first.resultId));
    return second;
  }
  /** Another task on the same installation gets a 403, blocking `chat.postMessage`. */
  async function blockPostMessageFromAnotherTask() {
    const origin = must(
      (await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId)))[0],
      "origin missing",
    );
    const other = await scaffoldTask(db, {
      accountId: s.accountId,
      userId: s.userId,
      taskNumber: 7152,
      taskSlug: "other-slack-task",
    });
    await updateTaskPolicy(db, other.taskId, { projectId: s.projectId });
    const channel = must(
      (
        await db
          .insert(taskChannels)
          .values({
            ...origin,
            id: randomUUID(),
            taskId: other.taskId,
            logicalKey: "slack:other-task",
            coordinates: {
              ...origin.coordinates,
              channel: "C_OTHER_TASK",
              thread_ts: "1700000002.000000",
            },
          })
          .returning()
      )[0],
      "other channel missing",
    );
    const op = await db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: other.taskId, channelId: channel.id },
        op: "post",
        payload: { op: "post", text: "Unrelated" },
        actor: { kind: "system" },
        idempotencyKey: "other-task-post",
      }),
    );
    await pass();
    expect(await outboxRow(op.id)).toMatchObject({ status: "failed" });
  }
  const rootRejections = [
    { name: "403", outcome: { kind: "http_error" as const, status: 403 } },
    { name: "not_in_channel", outcome: { kind: "error" as const, code: "not_in_channel" } },
  ];

  it("posts a plain root, then the Result card as its thread reply", async () => {
    const pending = await preparePendingResultDestination();
    await db.update(tasks).set({ title: "Fix *bold* & @alice" }).where(eq(tasks.id, s.taskId));
    const task = must(
      (await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0],
      "task missing",
    );
    await db.transaction((tx) =>
      armChannelTerminalResult(
        tx,
        task,
        "close-with-result",
        { status: "completed", summary: "Final Result" },
        { hasResult: true, attemptId },
      ),
    );
    const before = await db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.channelId, pending.id));
    expect(before).toHaveLength(2);
    const root = await channelRoot(pending.id);
    expect(root.payload).toMatchObject({
      automaticResult: true,
      text: "#7151 Fix *bold* & @alice",
    });
    const card = await projection();
    expect(await outboxRow(card.createOpId)).toMatchObject({
      op: "result_card",
      dependsOnOpId: root.id,
    });
    await pass();
    await passDue();
    const posts = fake.callsTo("chat.postMessage").map((call) => call.args);
    expect(posts).toHaveLength(2);
    const [rootPost, cardPost] = posts;
    if (!rootPost || !isJsonObject(rootPost) || !cardPost || !isJsonObject(cardPost))
      throw new Error("posts missing");
    expect(rootPost.text).toBe("#7151 Fix *bold* &amp; @alice");
    expect(rootPost).not.toHaveProperty("entities");
    expect(rootPost).not.toHaveProperty("thread_ts");
    expect(fake.callsTo("conversations.history")).toEqual([]);
    const rootTs = must((await outboxRow(root.id)).providerMessageId, "root ts missing");
    expect(cardPost.entities).toHaveLength(1);
    expect(cardPost.text).toBe("");
    expect(cardPost.thread_ts).toBe(rootTs);
    const sent = await projection();
    expect(sent.messageTs).not.toBeNull();
    expect(sent.messageTs).not.toBe(rootTs);
    const channel = async () =>
      must(
        (await db.select().from(taskChannels).where(eq(taskChannels.id, pending.id)))[0],
        "pending channel missing",
      );
    expect(await channel()).toMatchObject({
      status: "active",
      coordinates: { thread_ts: rootTs },
    });

    await requestResultCardDeletion(db, attemptId);
    await pass();
    expect(fake.callsTo("chat.delete").map((call) => call.args)).toEqual([
      expect.objectContaining({ ts: sent.messageTs }),
    ]);
    expect((await channel()).coordinates.thread_ts).toBe(rootTs);

    const second = await submitSecondAttempt();
    await bumpResultCards(db, second);
    await pass();
    const repost = fake.callsTo("chat.postMessage").map((call) => call.args);
    expect(repost).toHaveLength(3);
    expect(repost[2]).toMatchObject({ thread_ts: rootTs });
    expect((await projectionFor(second)).messageTs).not.toBeNull();
  });

  it.each(
    rootRejections.flatMap((rejection) => [
      { ...rejection, withdrawn: false },
      { ...rejection, withdrawn: true },
    ]),
  )(
    "records the pending card's Result failure behind a rejected root ($name, withdrawn=$withdrawn)",
    async ({ outcome, withdrawn }) => {
      await installLegacyTaskStatusPreset(db, s.taskId, "running");
      const pending = await preparePendingResultDestination();
      fake = createFakeSlackClient({ trackPostedMessages: true, postOutcomes: [outcome] });
      await bumpResultCards(db, attemptId);
      const root = await channelRoot(pending.id);
      const cardOpId = must((await projection()).createOpId, "card op missing");
      // Only the root is due, so a 403's block sweep settles the unclaimed card.
      await db
        .update(integrationOutbox)
        .set({ dueAt: new Date("2999-01-01T00:00:00Z") })
        .where(eq(integrationOutbox.id, cardOpId));
      expect((await pass()).map((row) => row.id)).toEqual([root.id]);
      // A 403 blocks the shared cause and its sweep fails the card in the root's settlement.
      expect((await outboxRow(cardOpId)).status).toBe(
        outcome.kind === "http_error" ? "failed" : "pending",
      );
      await passDue();
      expect(await outboxRow(root.id)).toMatchObject({ status: "failed" });
      expect(await outboxRow(cardOpId)).toMatchObject({ status: "failed" });
      expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
      expect(await failureRows()).toEqual(
        expect.arrayContaining([
          { outboxId: root.id, class: "system" },
          { outboxId: cardOpId, class: "origin_result" },
        ]),
      );
      expect(await failureRows()).toHaveLength(2);
      if (withdrawn)
        await db
          .update(resultAttempts)
          .set({ state: "invalidated" })
          .where(eq(resultAttempts.id, attemptId));
      await runDeliveryFailures();
      expect((await deliveryFailedOutboxIds()).sort()).toEqual([root.id, cardOpId].sort());
      expect(await taskPhase()).toBe(withdrawn ? "execute" : "closed");
      expect(
        (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
          (event) =>
            event.payload.type === "TaskFailed" &&
            event.payload.failureReason === "channel_delivery_failed",
        ),
      ).toHaveLength(withdrawn ? 0 : 1);
    },
  );

  it.each(rootRejections)(
    "keeps the task when the card's attempt is withdrawn before its rejected root, then fails on the next live card ($name)",
    async ({ outcome }) => {
      await installLegacyTaskStatusPreset(db, s.taskId, "running");
      const pending = await preparePendingResultDestination();
      fake = createFakeSlackClient({ trackPostedMessages: true, postOutcomes: [outcome] });
      await bumpResultCards(db, attemptId);
      const root = await channelRoot(pending.id);
      await db
        .update(resultAttempts)
        .set({ state: "invalidated" })
        .where(eq(resultAttempts.id, attemptId));
      await requestResultCardDeletion(db, attemptId);
      await pass();
      await passDue();
      expect(await outboxRow(root.id)).toMatchObject({ status: "failed" });
      await runDeliveryFailures();
      expect(await taskPhase()).toBe("execute");
      expect(await deliveryFailedOutboxIds()).toContain(root.id);

      const second = await submitSecondAttempt();
      await bumpResultCards(db, second);
      await passDue();
      const secondOpId = must((await projectionFor(second)).createOpId, "second card missing");
      expect(await outboxRow(secondOpId)).toMatchObject({
        status: "failed",
        dependsOnOpId: root.id,
      });
      expect(await failureRows()).toContainEqual({ outboxId: secondOpId, class: "origin_result" });
      expect(fake.callsTo("chat.postMessage")).toHaveLength(1);
      await runDeliveryFailures();
      expect(await taskPhase()).toBe("closed");
    },
  );

  it("keeps the task when a queued Result update failure's attempt is withdrawn", async () => {
    await installLegacyTaskStatusPreset(db, s.taskId, "running");
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      updateOutcomes: [{ kind: "http_error", status: 403 }],
    });
    await bumpResultCards(db, attemptId);
    await pass();
    expect((await projection()).messageTs).not.toBeNull();
    await bumpResultCards(db, attemptId);
    const opId = must((await projection()).lastOpId, "update missing");
    expect(await outboxRow(opId)).toMatchObject({
      op: "update",
      payload: { automaticResult: true, attemptId },
    });
    await pass();
    expect(await failureRows()).toEqual([{ outboxId: opId, class: "origin_result" }]);
    await db
      .update(resultAttempts)
      .set({ state: "invalidated" })
      .where(eq(resultAttempts.id, attemptId));
    await runDeliveryFailures();
    expect(await deliveryFailedOutboxIds()).toEqual([opId]);
    expect(await taskPhase()).toBe("execute");
  });

  it("leaves a card in an established thread repairable when another task blocks the connection", async () => {
    await installLegacyTaskStatusPreset(db, s.taskId, "running");
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      postOutcomes: [{ kind: "http_error", status: 403 }],
    });
    await blockPostMessageFromAnotherTask();
    await bumpResultCards(db, attemptId);
    await passDue();
    const cardOpId = must((await projection()).createOpId, "card op missing");
    expect(await outboxRow(cardOpId)).toMatchObject({
      status: "failed",
      lastErrorCode: "external_cause_blocked",
      dependsOnOpId: null,
    });
    expect((await failureRows()).filter((row) => row.outboxId === cardOpId)).toEqual([]);
    await runDeliveryFailures();
    expect(await taskPhase()).toBe("execute");
  });

  it("keeps the task when another task blocks the connection while its root is unconfirmed", async () => {
    await installLegacyTaskStatusPreset(db, s.taskId, "running");
    const pending = await preparePendingResultDestination();
    fake = createFakeSlackClient({
      trackPostedMessages: true,
      postOutcomes: [{ kind: "applied_then_timeout" }, { kind: "http_error", status: 403 }],
    });
    await bumpResultCards(db, attemptId);
    await pass();
    const root = await channelRoot(pending.id);
    expect(await outboxRow(root.id)).toMatchObject({ status: "unconfirmed" });
    await blockPostMessageFromAnotherTask();
    const cardOpId = must((await projection()).createOpId, "card op missing");
    expect(await outboxRow(cardOpId)).toMatchObject({
      status: "failed",
      lastErrorCode: "external_cause_blocked",
    });
    expect((await failureRows()).filter((row) => row.outboxId === cardOpId)).toEqual([]);
    await runDeliveryFailures();
    expect(await taskPhase()).toBe("execute");
  });

  it.each([false, true])(
    "never reposts an ambiguous plain root and posts its card only once confirmed (missing metadata=%s)",
    async (missingMetadata) => {
      const pending = await preparePendingResultDestination();
      fake = createFakeSlackClient({
        trackPostedMessages: true,
        stripReplyMetadata: missingMetadata,
        postOutcomes: [{ kind: "applied_then_timeout" }],
      });
      await bumpResultCards(db, attemptId);
      await pass();
      const root = await channelRoot(pending.id);
      expect(await outboxRow(root.id)).toMatchObject({ status: "unconfirmed" });
      for (let retry = 0; retry < 2; retry++) {
        await db
          .update(integrationOutbox)
          .set({ dueAt: new Date(0) })
          .where(eq(integrationOutbox.id, root.id));
        await pass(true);
        await passDue();
      }
      const posts = fake.callsTo("chat.postMessage").map((call) => call.args);
      expect(posts).toHaveLength(missingMetadata ? 1 : 2);
      const settled = await outboxRow(root.id);
      expect(settled.status).toBe(missingMetadata ? "unconfirmed" : "sent");
      const card = await projection();
      expect(card.messageTs === null).toBe(missingMetadata);
      if (!missingMetadata)
        expect(posts[1]).toMatchObject({ thread_ts: settled.providerMessageId });
      const channel = must(
        (await db.select().from(taskChannels).where(eq(taskChannels.id, pending.id)))[0],
        "channel missing",
      );
      expect(channel.coordinates.thread_ts ?? null).toBe(
        missingMetadata ? null : settled.providerMessageId,
      );
    },
  );

  it.each([
    { checked: true, includeOrigin: false, expected: 1 },
    { checked: false, includeOrigin: false, expected: 0 },
    { checked: true, includeOrigin: true, expected: 2 },
  ])(
    "delivers one automatic card per eligible destination checked=$checked origin=$includeOrigin",
    async ({ checked, includeOrigin, expected }) => {
      const origin = must(
        (await db.select().from(taskChannels).where(eq(taskChannels.taskId, s.taskId)))[0],
        "origin missing",
      );
      await db.insert(taskChannels).values({
        ...origin,
        id: crypto.randomUUID(),
        logicalKey: "slack:checked-side",
        result: checked,
        coordinates: {
          ...origin.coordinates,
          channel: "C_EXTRA_CARD",
          thread_ts: "1700000001.000000",
        },
      });
      if (!includeOrigin)
        await db
          .update(tasks)
          .set({ integrationOriginChannelKey: "other-origin" })
          .where(eq(tasks.id, s.taskId));
      await db.update(taskChannels).set({ result: false }).where(eq(taskChannels.id, origin.id));
      await bumpResultCards(db, attemptId);
      await pass();
      await bumpResultCards(db, attemptId);
      await pass();
      expect(await db.select().from(slackResultCardProjections)).toHaveLength(expected);
      expect(fake.callsTo("chat.postMessage")).toHaveLength(expected);
      expect(fake.callsTo("chat.update")).toHaveLength(expected);
      const ops = await db
        .select()
        .from(integrationOutbox)
        .where(eq(integrationOutbox.taskId, s.taskId));
      expect(ops.every((op) => op.status === "sent")).toBe(true);
    },
  );
});

/** Read controls from the exact Work Object sent by the registered outbox provider. */
function renderedCapability(fake: FakeSlackClient, kind: string, projectionId?: string): string {
  const actionId = slackCapabilityActionId(kind);
  function find(value: JsonValue | null): string | null {
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = find(item);
        if (found) return found;
      }
    } else if (value && isJsonObject(value)) {
      if (
        value.action_id === actionId &&
        typeof value.value === "string" &&
        (!projectionId ||
          parseSlackCapabilityValue(value.value)?.targetId.split(":")[0] === projectionId)
      )
        return value.value;
      for (const item of Object.values(value)) {
        const found = find(item);
        if (found) return found;
      }
    }
    return null;
  }
  for (const call of [
    ...fake.callsTo("chat.postMessage"),
    ...fake.callsTo("chat.update"),
  ].reverse()) {
    const value = find(call.args);
    if (value) return value;
  }
  throw new Error(`rendered ${actionId} missing`);
}

function publicationModal(fake: FakeSlackClient) {
  const args = fake.callsTo("views.open").at(-1)?.args;
  const view = args && isJsonObject(args) ? args.view : null;
  return z
    .object({
      private_metadata: z.string(),
      callback_id: z.literal("result.publish_confirm"),
      submit: z.object({ text: z.string() }),
      close: z.object({ text: z.string() }),
      blocks: z.array(
        z.object({
          type: z.string(),
          block_id: z.string().optional(),
          element: z
            .object({
              options: z.array(z.object({ value: z.uuid(), text: z.object({ text: z.string() }) })),
              initial_option: z.object({ value: z.uuid() }).optional(),
            })
            .optional(),
        }),
      ),
    })
    .parse(view);
}

function publicationSelection(
  modal: ReturnType<typeof publicationModal>,
  requestId: string,
): JsonObject {
  return {
    type: "view_submission",
    user: { id: REVIEWER_SLACK_USER },
    trigger_id: randomUUID(),
    view: {
      id: "VCANVASPUBLISH",
      hash: randomUUID(),
      private_metadata: modal.private_metadata,
      state: {
        values: { publication: { destination: { selected_option: { value: requestId } } } },
      },
    },
  };
}

function cardPress(fixture: SlackReviewFixture, capability: string): JsonObject {
  const target = parseSlackCapabilityValue(capability);
  if (!target) throw new Error("rendered capability malformed");
  return {
    type: "block_actions",
    user: { id: REVIEWER_SLACK_USER },
    trigger_id: randomUUID(),
    channel: { id: fixture.reviewChannelId },
    message: {
      ts: must(fixture.card.messageTs, "card message not delivered"),
      thread_ts: "1700000000.000001",
    },
    actions: [
      {
        action_id: slackCapabilityActionId(target.kind),
        action_ts: randomUUID(),
        value: capability,
      },
    ],
  };
}

describe("rendered core Result Publish capability", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  const originalOrigin = process.env.UNC_PUBLIC_URL;
  afterEach(async () => {
    setSlackRoutingClientFactory();
    await destroyTestDatabase(pglite);
    if (originalOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
    else process.env.UNC_PUBLIC_URL = originalOrigin;
  });
  async function setup(
    privateOrigin = false,
    options: Parameters<typeof seedSlackReviewFixture>[1] = {},
  ) {
    ({ db, pglite } = await createTestDatabase());
    const fixture = await seedSlackReviewFixture(db, { privateOrigin, ...options });
    const fake = createFakeSlackClient({
      trackPostedMessages: true,
      members: { [fixture.publicChannelId]: [REVIEWER_SLACK_USER], C_OTHER: [REVIEWER_SLACK_USER] },
      authTest: {
        team_id: fixture.slack.integration.externalWorkspaceId,
        user_id: fixture.slack.integration.botUserId,
      },
      users: {
        [REVIEWER_SLACK_USER]: {
          id: REVIEWER_SLACK_USER,
          team_id: "T1",
          name: "reviewer",
          deleted: false,
          is_bot: false,
        },
      },
    });
    setSlackRoutingClientFactory(() => fake);
    for (let pass = 0; pass < 3; pass++) await runCoreResultCardPass(db);
    const [sentProjection] = await db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, fixture.card.id));
    Object.assign(fixture.card, must(sentProjection, "sent projection missing"));
    async function deliver(payload: JsonObject, integration = fixture.slack.integration) {
      const normalized = normalizeSlackPress(integration, payload);
      if (!normalized) throw new Error("press did not normalize");
      const after: (() => Promise<void>)[] = [];
      await processSlackPressInline(db, integration, normalized, {
        clientFactory: () => fake,
        budgetMs: 20_000,
        after: (work) => {
          after.push(work);
        },
      });
      for (const work of after) await work();
    }
    async function open() {
      const [projection] = await db
        .select()
        .from(slackResultCardProjections)
        .where(eq(slackResultCardProjections.id, fixture.card.id));
      Object.assign(fixture.card, must(projection, "projection missing"));
      const value = renderedCapability(fake, "result.publish", fixture.card.id);
      expect(parseSlackCapabilityValue(value)).toMatchObject({
        kind: "result.publish",
        targetId: fixture.card.id,
        taskId: fixture.task.taskId,
        generation: fixture.card.generation,
      });
      const modalCount = fake.callsTo("views.open").length;
      await deliver(cardPress(fixture, value));
      expect(fake.callsTo("views.open")).toHaveLength(modalCount + 1);
      const modal = publicationModal(fake);
      const select = modal.blocks.find((block) => block.block_id === "publication")?.element;
      if (!select?.options.length) throw new Error("publication options missing");
      return { modal, select };
    }
    return { fixture, fake, deliver, open };
  }
  async function crossSourceProposal(
    host: ScaffoldResult,
    slack: SlackReviewFixture["slack"],
    privateOrigin: boolean,
    options: {
      sourceLess?: boolean;
      beforeAttach?: (source: {
        alice: ScaffoldResult;
        library: Awaited<ReturnType<typeof createDocumentAsHuman>>;
      }) => Promise<void>;
    } = {},
  ) {
    const aliceUserId = ulid();
    await db
      .insert(users)
      .values({ id: aliceUserId, name: "Alice", email: `${aliceUserId}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: host.accountId,
      userId: aliceUserId,
      role: "admin",
      createdAt: new Date(),
    });
    const alice = await scaffoldTask(db, {
      accountId: host.accountId,
      userId: aliceUserId,
      withWorker: false,
    });
    await seedSlackProjectAccess(db, slack.integration, alice.projectId);
    const sourceBinding = await seedSlackBinding(db, alice, slack.integration);
    await seedExternalIdentity(db, alice, {
      externalUserId: "UALICE",
      workspaceId: must(slack.integration.externalWorkspaceId, "workspace missing"),
    });
    const [sourceChannel] = await db
      .insert(taskChannels)
      .values({
        taskId: alice.taskId,
        provider: "slack",
        kind: privateOrigin ? "dm" : "thread",
        logicalKey: "slack:alice-source",
        privacy: privateOrigin ? "private" : "public",
        ownerUserId: privateOrigin ? alice.userId : null,
        coordinates: {
          installationId: slack.integration.id,
          channel: privateOrigin ? "DALICE" : "CALICE",
          thread_ts: "1700000001.000001",
          ...(privateOrigin ? { ownerProviderUserId: "UALICE" } : {}),
        },
        accessRevision: slack.integration.accessRevision,
        bindingRevision: sourceBinding.bindingRevision,
      })
      .returning();
    await db
      .update(tasks)
      .set({ integrationOriginChannelKey: "slack:alice-source" })
      .where(eq(tasks.id, alice.taskId));
    const actor = { projectId: alice.projectId, userId: alice.userId };
    const draft = await createDocumentAsHuman(db, actor, {
      placement: options.sourceLess ? "library" : "task",
      ...(options.sourceLess ? {} : { taskId: alice.taskId }),
      title: "Alice source document",
      kind: "general",
      body: "Alice's original content",
      rationale: "Create source-owned document.",
    });
    const library = options.sourceLess
      ? draft
      : await promoteDocumentAsHuman(db, actor, {
          documentId: draft.id,
          version: draft.version,
          rationale: "Place document in Library without changing provenance.",
        });
    const [document] = await db.select().from(documents).where(eq(documents.id, library.id));
    expect(document).toMatchObject({
      placement: "library",
      taskId: null,
      sourceTaskId: options.sourceLess ? null : alice.taskId,
      sourceTaskNumber: options.sourceLess ? null : alice.taskNumber,
    });
    if (options.sourceLess) expect(document?.sourceTaskTitle).toBeNull();
    else expect(typeof document?.sourceTaskTitle).toBe("string");
    await options.beforeAttach?.({ alice, library });
    const attached = await grantDocumentAttachmentAsHuman(db, actor, {
      documentId: library.id,
      taskId: host.taskId,
      revisionId: library.revision.id,
      role: "dependency",
      agentAccess: "edit",
    });
    expect(attached.attachment).toMatchObject({
      documentId: library.id,
      taskId: host.taskId,
      agentAccess: "edit",
      revokedAt: null,
    });
    const source = must(sourceChannel, "Alice source channel missing");
    expect(source.ownerUserId).toBe(privateOrigin ? alice.userId : null);
    const session = buildMcpSession(host, "coordinator");
    const proposal = await updateDocumentProposal(
      db,
      session,
      {
        ref: library.resultRef,
        body: "Bob proposes an edit, not disclosure consent.",
        rationale: "Review edit-attached source document.",
      },
      documentProposalMutationCommand(session, "update_document", 1),
    );
    return { alice, source, library, proposal };
  }
  async function deleteLibrarySource(
    alice: ScaffoldResult,
    documentId: string,
    deletion: "retention" | "foreign_key" = "retention",
  ) {
    const [before] = await db.select().from(documents).where(eq(documents.id, documentId));
    const original = must(before, "source document missing before deletion");
    const [owner] = await db.select().from(tasks).where(eq(tasks.id, alice.taskId));
    expect(original.sourceTaskId).toBe(alice.taskId);
    expect(original.sourceTaskNumber).toBe(alice.taskNumber);
    expect(original.sourceTaskTitle).toBe(must(owner, "source task missing").title);
    expect(original.sourceTaskTitle).not.toBeNull();
    await db.transaction(async (tx) => {
      await prepareHardDelete(tx, { taskIds: [alice.taskId], projectIds: [] });
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, alice.taskId)).for("update");
      if (deletion === "retention")
        await prepareTaskDocumentsForRetention(tx, {
          projectId: alice.projectId,
          taskId: alice.taskId,
        });
      await tx.delete(tasks).where(eq(tasks.id, alice.taskId));
    });
    expect(await db.select().from(tasks).where(eq(tasks.id, alice.taskId))).toEqual([]);
    const [retained] = await db.select().from(documents).where(eq(documents.id, documentId));
    expect(retained).toMatchObject({
      placement: "library",
      taskId: null,
      sourceTaskId: null,
      sourceTaskNumber: original.sourceTaskNumber,
      sourceTaskTitle: original.sourceTaskTitle,
      currentRevisionId: original.currentRevisionId,
      body: original.body,
    });
  }
  function publicationCaller(fixture: SlackReviewFixture, userId = fixture.task.userId) {
    const now = new Date();
    return taskOrchestrationRouter.createCaller({
      db,
      session: {
        session: {
          id: ulid(),
          userId,
          token: "publication-regression",
          expiresAt: new Date(now.getTime() + 86_400_000),
          createdAt: now,
          updatedAt: now,
          activeOrganizationId: fixture.task.accountId,
        },
        user: {
          id: userId,
          name: "Publication reviewer",
          email: `${userId}@test.local`,
          emailVerified: true,
          image: null,
          createdAt: now,
          updatedAt: now,
        },
      },
    });
  }

  async function mappedOtherMember(fixture: SlackReviewFixture, fake: FakeSlackClient) {
    const userId = ulid();
    await db
      .insert(users)
      .values({ id: userId, name: "another-reviewer", email: `${userId}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: fixture.task.accountId,
      userId,
      role: "member",
      createdAt: new Date(),
    });
    await seedExternalIdentity(db, fixture.task, { externalUserId: "UOTHER", userId });
    fake.setUser({
      id: "UOTHER",
      team_id: "T1",
      name: "another-reviewer",
      is_bot: false,
      deleted: false,
    });
  }
  async function effects() {
    return {
      reviews: await db.select().from(resultReviews),
      grants: await db.select().from(integrationDisclosureGrants),
      sync: await db.select().from(canvasSyncRequests),
      bindings: await db.select().from(documentBindings),
      revisions: await db.select().from(documentRevisions),
      documents: await db
        .select({ id: documents.id, revision: documents.currentRevisionId })
        .from(documents),
      requests: await db.select().from(slackCanvasPublishRequests),
      associations: await db.select().from(slackCanvasPublicationDocuments),
    };
  }
  function expectNoCanvasIo(fake: FakeSlackClient) {
    expect(
      fake.calls.filter((call) =>
        /^(canvases\.|files\.(setPublic|revokePublic))/.test(call.method),
      ),
    ).toEqual([]);
  }
  async function addDestination(fixture: SlackReviewFixture, channel = "C_OTHER") {
    const [row] = await db
      .insert(taskChannels)
      .values({
        taskId: fixture.task.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: `slack:publish:${channel}`,
        result: true,
        side: false,
        coordinates: {
          installationId: fixture.slack.integration.id,
          channel,
          thread_ts: "1700000000.000009",
        },
        accessRevision: fixture.slack.integration.accessRevision,
        bindingRevision: fixture.slack.binding.bindingRevision,
      })
      .returning();
    return must(row, "destination missing");
  }

  it("answers a refused Publish confirmation with the acceptance warning and nudges", async () => {
    const { fixture, fake, deliver, open } = await setup();
    await db.insert(agents).values({
      taskId: fixture.task.taskId,
      roleId: fixture.task.workerRoleId,
      state: "idle",
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/wt-publish-worker",
      branchName: "publish-worker",
      wireName: "publish-worker",
      instanceIndex: 2,
    });
    const { modal, select } = await open();
    const id = must(select.options[0], "publication choice missing").value;
    await deliver(publicationSelection(modal, id));
    expect(await db.select().from(resultReviews)).toEqual([]);
    const replies = [...fake.callsTo("response_url"), ...fake.callsTo("chat.postEphemeral")].map(
      (call) => (isJsonObject(call.args) ? call.args.text : null),
    );
    expect(replies).toContain(resultAcceptanceRefusalWarning("workers_unstopped", "nudged"));
    await flushBackgroundWork();
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, fixture.task.taskId),
            eq(pendingAgentInputs.kind, "result_accept_workers_unstopped_nudge"),
          ),
        ),
    ).toHaveLength(1);
  });

  it("opens visible Publish with every attached destination, and Cancel consumes nothing", async () => {
    const { fixture, fake, open } = await setup();
    const other = await addDestination(fixture);
    const { modal, select } = await open();
    expect(select.options).toHaveLength(2);
    expect(select.initial_option).toBeUndefined();
    expect(modal.submit.text).toBe("Publish");
    expect(modal.close.text).toBe("Cancel");
    const requests = await db.select().from(slackCanvasPublishRequests);
    expect(requests).toHaveLength(2);
    expect(
      requests.find((r) => r.selectedDestinationTaskChannelId === fixture.card.channelId),
    ).toMatchObject({
      actorUserId: fixture.task.userId,
      selectedDestinationTaskChannelId: fixture.card.channelId,
      consumedAt: null,
      consumedCommandId: null,
      snapshot: {
        surface: { kind: "card", projectionId: fixture.card.id },
        principal: { kind: "channel", id: "C_REVIEW" },
      },
    });
    expect(requests.map((r) => r.selectedDestinationTaskChannelId).sort()).toEqual(
      [fixture.card.channelId, other.id].sort(),
    );
    expect(await db.select().from(resultReviews)).toEqual([]);
    expect(await db.select().from(canvasSyncRequests)).toEqual([]);
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
    expect(await db.select().from(documentBindings)).toEqual([]);
    expectNoCanvasIo(fake);
    // Cancel is modal dismissal: no confirm occurrence is admitted.
    expect((await db.select().from(resultAttempts))[0]?.state).toBe("submitted");
    const associations = await db.select().from(slackCanvasPublicationDocuments);
    expect(associations.length).toBeGreaterThan(0);
    expect(associations.every((row) => row.appliedRevisionId === null)).toBe(true);
  });

  it("replays an exact opening but gives a distinct press fresh immutable drafts after expiry on the same card generation", async () => {
    const { fixture, fake, deliver } = await setup();
    const capability = renderedCapability(fake, "result.publish", fixture.card.id);
    const press = cardPress(fixture, capability);
    await deliver(press);
    const oldModal = publicationModal(fake);
    const oldRequests = await db.select().from(slackCanvasPublishRequests);
    expect(oldRequests).toHaveLength(1);
    const oldRequest = must(oldRequests[0], "original choice missing");
    const oldAssociations = await db.select().from(slackCanvasPublicationDocuments);
    expect(oldAssociations.length).toBeGreaterThan(0);

    await deliver(press);
    expect(await db.select().from(slackCanvasPublishRequests)).toEqual(oldRequests);
    expect(await db.select().from(slackCanvasPublicationDocuments)).toEqual(oldAssociations);

    await db
      .update(slackCanvasPublishRequests)
      .set({ expiresAt: new Date(0) })
      .where(eq(slackCanvasPublishRequests.id, oldRequest.id));
    const expired = await effects();
    await deliver(press);
    expect(await effects()).toEqual(expired);

    // A new action occurrence retains the exact rendered projection and generation.
    const newPress = cardPress(fixture, capability);
    expect(
      normalizeSlackPress(fixture.slack.integration, newPress)?.occurrence.occurrenceId,
    ).not.toBe(normalizeSlackPress(fixture.slack.integration, press)?.occurrence.occurrenceId);
    const modalCount = fake.callsTo("views.open").length;
    await deliver(newPress);
    expect(fake.callsTo("views.open")).toHaveLength(modalCount + 1);
    const newModal = publicationModal(fake);
    const newRequests = await db.select().from(slackCanvasPublishRequests);
    expect(newRequests).toHaveLength(2);
    const newRequest = must(
      newRequests.find((row) => row.id !== oldRequest.id),
      "fresh choice missing",
    );
    expect(newRequest.requestNonce).not.toBe(oldRequest.requestNonce);
    expect(newRequest.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(newRequest.snapshot.surface).toEqual(oldRequest.snapshot.surface);
    expect(newRequest.snapshot.documents).toEqual(oldRequest.snapshot.documents);
    expect(newRequests.find((row) => row.id === oldRequest.id)).toEqual({
      ...oldRequest,
      expiresAt: new Date(0),
    });
    expect(await db.select().from(resultReviews)).toEqual([]);
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
    expect(await db.select().from(canvasSyncRequests)).toEqual([]);
    expect(await db.select().from(documentBindings)).toEqual([]);
    const [projection] = await db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, fixture.card.id));
    expect(projection?.generation).toBe(fixture.card.generation);

    const beforeStaleConfirm = await effects();
    await deliver(publicationSelection(oldModal, oldRequest.id));
    expect(await effects()).toEqual(beforeStaleConfirm);
    const confirmation = publicationSelection(newModal, newRequest.id);
    await deliver(confirmation);
    expect(await db.select().from(resultReviews)).toHaveLength(1);
    expect(await db.select().from(canvasSyncRequests)).toHaveLength(1);
    await db
      .update(slackCanvasPublishRequests)
      .set({ expiresAt: new Date(0) })
      .where(eq(slackCanvasPublishRequests.id, newRequest.id));
    const consumed = await effects();
    expect(consumed.requests.find((row) => row.id === newRequest.id)?.consumedAt).toBeInstanceOf(
      Date,
    );
    await deliver(confirmation);
    expect(await effects()).toEqual(consumed);
    expectNoCanvasIo(fake);
  });

  it("opens Publish only from the origin card and binds destination choices to that surface", async () => {
    const { fixture, fake, deliver } = await setup();
    await db
      .update(tasks)
      .set({ automaticResultChannelKey: null })
      .where(eq(tasks.id, fixture.task.taskId));
    const attached = await addDestination(fixture);
    await db.update(taskChannels).set({ result: false }).where(eq(taskChannels.id, attached.id));
    await bumpResultCards(db, fixture.submitted.attemptId);
    for (let pass = 0; pass < 3; pass++) await runCoreResultCardPass(db);
    const projections = await db
      .select()
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.attemptId, fixture.submitted.attemptId));
    expect(projections).toHaveLength(1);
    for (const projection of projections) {
      const [channel] = await db
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, projection.channelId));
      const destination = must(channel, "card channel missing");
      const value = renderedCapability(fake, "result.publish", projection.id);
      const payload = cardPress(fixture, value);
      payload.channel = { id: destination.coordinates.channel ?? null };
      payload.message = {
        ts: projection.messageTs,
        thread_ts: destination.coordinates.thread_ts ?? null,
      };
      const modalCount = fake.callsTo("views.open").length;
      await deliver(payload);
      expect(fake.callsTo("views.open")).toHaveLength(modalCount + 1);
      const modal = publicationModal(fake);
      const select = must(
        modal.blocks.find((block) => block.block_id === "publication")?.element,
        "select missing",
      );
      expect(select.options).toHaveLength(2);
      const requestId = must(select.options[0], "choice missing").value;
      const [request] = await db
        .select()
        .from(slackCanvasPublishRequests)
        .where(eq(slackCanvasPublishRequests.id, requestId));
      expect(request).toMatchObject({
        snapshot: { surface: { kind: "card", projectionId: projection.id } },
        consumedAt: null,
      });
    }
    expect(await db.select().from(resultReviews)).toEqual([]);
    expect(await db.select().from(canvasSyncRequests)).toEqual([]);
  });

  it("offers every eligible private-owner destination as a unique frozen request and does not auto-select multiple audiences", async () => {
    const { fixture, open } = await setup(true);
    const first = await addDestination(fixture, "C_FIRST");
    const second = await addDestination(fixture, "C_SECOND");
    const { select } = await open();
    expect(select.options).toHaveLength(3);
    expect(select.initial_option).toBeUndefined();
    expect(new Set(select.options.map((option) => option.value)).size).toBe(3);
    const requests = await db.select().from(slackCanvasPublishRequests);
    expect(requests.map((row) => row.selectedDestinationTaskChannelId).sort()).toEqual(
      [fixture.card.channelId, first.id, second.id].sort(),
    );
    expect(new Set(requests.map((row) => row.requestNonce)).size).toBe(1);
    expect(requests.every((row) => row.consumedAt === null)).toBe(true);
    expect(await db.select().from(resultReviews)).toEqual([]);
    expect(await db.select().from(canvasSyncRequests)).toEqual([]);
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
  });

  it("auto-selects the original owner's sole private audience without creating consent", async () => {
    const { fixture, open } = await setup(true);
    const { select } = await open();
    expect(select.options).toHaveLength(1);
    expect(select.initial_option?.value).toBe(select.options[0]?.value);
    const [request] = await db.select().from(slackCanvasPublishRequests);
    expect(request).toMatchObject({
      selectedDestinationTaskChannelId: fixture.card.channelId,
      snapshot: { principal: { kind: "user", id: REVIEWER_SLACK_USER } },
      consumedAt: null,
    });
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
  });

  it.each([false, true])(
    "prepares web, card and embed for an edit-attached source without source consent (mixed=%s)",
    async (mixed) => {
      const { fixture, fake, deliver } = await setup(false, {
        publicChannelId: "CREVIEW",
        proposal: mixed,
        prepareProposalRefs: async (host, slack) => [
          (await crossSourceProposal(host, slack, true)).proposal.result_ref,
        ],
      });
      const web = await publicationCaller(fixture).prepareResultDocumentPublication({
        projectId: fixture.task.projectId,
        taskId: fixture.task.taskId,
        resultId: fixture.submitted.resultId,
        attemptId: fixture.submitted.attemptId,
        provider: "slack",
        requestNonce: `cross-source-web-${mixed}`,
      });
      expect(web).toHaveLength(1);
      await deliver(
        cardPress(fixture, renderedCapability(fake, "result.publish", fixture.card.id)),
      );
      expect(fake.callsTo("views.open")).toHaveLength(1);
      const token = await mintReviewToken(db, fixture);
      const embedded = await actWithSlackReviewPublicationCapability(db, token, {
        action: "prepare",
        provider: "slack",
        requestNonce: "cross-source-embed",
      });
      expect("choices" in embedded && embedded.choices).toHaveLength(1);
      expect((await effects()).reviews).toEqual([]);
      expect((await effects()).grants).toEqual([]);
      expectNoCanvasIo(fake);
    },
  );

  it.each(["retention", "foreign_key"] as const)(
    "prepares an edit-attached Library document with retained provenance (deletion=%s)",
    async (deletion) => {
      const { fixture, fake, deliver } = await setup(false, {
        publicChannelId: "CREVIEW",
        proposal: false,
        prepareProposalRefs: async (host, slack) => [
          (
            await crossSourceProposal(host, slack, true, {
              beforeAttach: ({ alice, library }) =>
                deleteLibrarySource(alice, library.id, deletion),
            })
          ).proposal.result_ref,
        ],
      });
      expect(
        await publicationCaller(fixture).prepareResultDocumentPublication({
          projectId: fixture.task.projectId,
          taskId: fixture.task.taskId,
          resultId: fixture.submitted.resultId,
          attemptId: fixture.submitted.attemptId,
          provider: "slack",
          requestNonce: `retained-source-web-${deletion}`,
        }),
      ).toHaveLength(1);
      await deliver(
        cardPress(fixture, renderedCapability(fake, "result.publish", fixture.card.id)),
      );
      expect(fake.callsTo("views.open")).toHaveLength(1);
      const token = await mintReviewToken(db, fixture);
      const prepared = await actWithSlackReviewPublicationCapability(db, token, {
        action: "prepare",
        provider: "slack",
        requestNonce: `retained-source-embed-${deletion}`,
      });
      expect("choices" in prepared && prepared.choices).toHaveLength(1);
      expect((await effects()).grants).toEqual([]);
      expectNoCanvasIo(fake);
    },
  );

  it("refuses a prepared public-source confirmation after retaining its source", async () => {
    let source: Awaited<ReturnType<typeof crossSourceProposal>> | undefined;
    const { fake, deliver, open } = await setup(false, {
      publicChannelId: "CREVIEW",
      proposal: false,
      prepareProposalRefs: async (host, slack) => {
        source = await crossSourceProposal(host, slack, false);
        return [source.proposal.result_ref];
      },
    });
    const actualSource = must(source, "prepared document source missing");
    const { modal, select } = await open();
    const id = must(select.options[0], "prepared choice missing").value;
    await deleteLibrarySource(actualSource.alice, actualSource.library.id);
    const before = await effects();
    await deliver(publicationSelection(modal, id));
    expect(await effects()).toEqual(before);
    expect(before.requests).toHaveLength(1);
    expect(before.requests[0]?.consumedAt).toBeNull();
    expect(before.reviews).toEqual([]);
    expect(before.grants).toEqual([]);
    expect(before.sync.filter((row) => row.publicationRequestId !== null)).toEqual([]);
    expectNoCanvasIo(fake);
  });

  it("publishes a genuinely source-less Library EDIT proposal without inventing former-source authority", async () => {
    let source: Awaited<ReturnType<typeof crossSourceProposal>> | undefined;
    const { fake, deliver, open } = await setup(false, {
      publicChannelId: "CREVIEW",
      proposal: false,
      prepareProposalRefs: async (host, slack) => {
        source = await crossSourceProposal(host, slack, false, { sourceLess: true });
        return [source.proposal.result_ref];
      },
    });
    const actualSource = must(source, "source-less Library document missing");
    await grantDocumentAttachmentAsHuman(
      db,
      {
        projectId: actualSource.alice.projectId,
        userId: actualSource.alice.userId,
      },
      {
        documentId: actualSource.library.id,
        taskId: actualSource.alice.taskId,
        revisionId: actualSource.library.revision.id,
        role: "dependency",
        agentAccess: "edit",
      },
    );
    const { modal, select } = await open();
    const id = must(select.options[0], "source-less choice missing").value;
    const [request] = await db
      .select()
      .from(slackCanvasPublishRequests)
      .where(eq(slackCanvasPublishRequests.id, id));
    expect(request?.snapshot.documents).toEqual([
      expect.objectContaining({ documentId: actualSource.library.id, documentOwnerTaskId: null }),
    ]);
    await deliver(publicationSelection(modal, id));
    const accepted = await effects();
    expect(accepted.reviews).toHaveLength(1);
    expect(accepted.requests[0]?.consumedAt).toBeInstanceOf(Date);
    expect(accepted.grants).toEqual([]);
    const demand = must(
      accepted.sync.find((row) => row.publicationRequestId === id),
      "source-less applied publication demand missing",
    );
    const proof = must(await readCanvasPublicationDemand(db, demand), "source-less proof missing");
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(true);
    await runCanvasSyncDrainLane(db);
    const [binding] = await db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.documentId, actualSource.library.id));
    const entitlements = await readCanvasAccessEntitlements(
      db,
      must(binding, "source-less binding missing"),
    );
    const resolution = createCanvasHostResolution(db);
    const load = vi.spyOn(slackAccess, "loadSlackBindingAuthorityContext");
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof, resolution.routing)).toBe(true);
    await readCanvasAccessEntitlements(db, must(binding, "binding missing"), resolution);
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof, resolution.routing)).toBe(true);
    // Captured publication binding, channel authority and native hosts share each exact binding.
    const keys = load.mock.calls.map(([, target]) => JSON.stringify(target));
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys).size).toBe(keys.length);
    const loads = load.mock.calls.length;
    await readCanvasAccessEntitlements(db, must(binding, "binding missing"));
    expect(load.mock.calls.length).toBeGreaterThan(loads);
    load.mockRestore();
    expect(entitlements.desired).toContainEqual(proof.request.snapshot.principal);
    expect(entitlements.reasons.some((reason) => reason.grant && reason.publication !== null)).toBe(
      true,
    );
    expect(entitlements.reasons.some((reason) => reason.grant && reason.publication === null)).toBe(
      true,
    );
    expectNoCanvasIo(fake);
  });

  it.each(["retention", "foreign_key"] as const)(
    "withdraws a retained consumed publication demand after source deletion (deletion=%s)",
    async (deletion) => {
      let source: Awaited<ReturnType<typeof crossSourceProposal>> | undefined;
      const { fake, deliver, open } = await setup(false, {
        publicChannelId: "CREVIEW",
        proposal: false,
        prepareProposalRefs: async (host, slack) => {
          source = await crossSourceProposal(host, slack, false);
          return [source.proposal.result_ref];
        },
      });
      const actualSource = must(source, "public document source missing");
      const { modal, select } = await open();
      const id = must(select.options[0], "public source choice missing").value;
      await deliver(publicationSelection(modal, id));
      const [demand] = await db
        .select()
        .from(canvasSyncRequests)
        .where(eq(canvasSyncRequests.publicationRequestId, id));
      const applied = must(demand, "applied public-source demand missing");
      const proof = must(
        await readCanvasPublicationDemand(db, applied),
        "public-source proof missing",
      );
      expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(true);
      await runCanvasSyncDrainLane(db);
      const [binding] = await db
        .select()
        .from(documentBindings)
        .where(eq(documentBindings.documentId, actualSource.library.id));
      const actualBinding = must(binding, "public-source binding missing");
      const eligible = await readCanvasAccessEntitlements(db, actualBinding);
      expect(eligible.desired).toContainEqual(proof.request.snapshot.principal);
      expect(eligible.reasons.some((reason) => reason.grant && reason.publication === null)).toBe(
        true,
      );
      const beforeDeletion = await effects();
      await deleteLibrarySource(actualSource.alice, actualSource.library.id, deletion);
      const retained = await effects();
      expect(retained.associations).toEqual(beforeDeletion.associations);
      expect(retained.bindings).toEqual(beforeDeletion.bindings);
      expect(retained.sync).toEqual(beforeDeletion.sync);
      expect(await readCanvasPublicationDemand(db, applied)).toBeNull();
      expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(false);
      const entitlements = await readCanvasAccessEntitlements(db, actualBinding);
      expect(entitlements.publications).toEqual([]);
      expect(entitlements.desired).toEqual([]);
      expect(entitlements.reasons.filter((reason) => reason.grant)).toEqual([]);
      expect(await effects()).toEqual(retained);
      expectNoCanvasIo(fake);
    },
  );

  it("consumes a frozen destination independently of changes to a document source channel", async () => {
    let source: Awaited<ReturnType<typeof crossSourceProposal>> | undefined;
    const { fake, deliver, open } = await setup(false, {
      publicChannelId: "CREVIEW",
      proposal: false,
      prepareProposalRefs: async (host, slack) => {
        source = await crossSourceProposal(host, slack, false);
        return [source.proposal.result_ref];
      },
    });
    const actualSource = must(source, "prepared document source missing");
    const { modal, select } = await open();
    const requestId = must(select.options[0], "prepared choice missing").value;
    await db
      .update(taskChannels)
      .set({
        kind: "dm",
        privacy: "private",
        ownerUserId: actualSource.alice.userId,
        coordinates: {
          ...actualSource.source.coordinates,
          channel: "DALICE",
          ownerProviderUserId: "UALICE",
        },
      })
      .where(eq(taskChannels.id, actualSource.source.id));
    await deliver(publicationSelection(modal, requestId));
    const accepted = await effects();
    expect(accepted.requests[0]?.consumedAt).toBeInstanceOf(Date);
    expect(accepted.reviews).toHaveLength(1);
    expect(accepted.grants).toEqual([]);
    expect(accepted.sync.some((row) => row.publicationRequestId === requestId)).toBe(true);
    expectNoCanvasIo(fake);
  });

  it("keeps a compatible Library EDIT publication authorized when its source channel changes", async () => {
    let source: Awaited<ReturnType<typeof crossSourceProposal>> | undefined;
    const { fake, deliver, open } = await setup(false, {
      publicChannelId: "CREVIEW",
      proposal: false,
      prepareProposalRefs: async (host, slack) => {
        source = await crossSourceProposal(host, slack, false);
        return [source.proposal.result_ref];
      },
    });
    const actualSource = must(source, "public document source missing");
    const { modal, select } = await open();
    const id = must(select.options[0], "public source choice missing").value;
    const [prepared] = await db
      .select()
      .from(slackCanvasPublishRequests)
      .where(eq(slackCanvasPublishRequests.id, id));
    expect(prepared?.snapshot.documents).toEqual([
      expect.objectContaining({
        documentId: actualSource.library.id,
        documentOwnerTaskId: actualSource.alice.taskId,
        sourceRevisionId: actualSource.library.revision.id,
      }),
    ]);
    await deliver(publicationSelection(modal, id));
    const [demand] = await db
      .select()
      .from(canvasSyncRequests)
      .where(eq(canvasSyncRequests.publicationRequestId, id));
    const applied = must(demand, "real cross-public application demand missing");
    const proof = must(
      await readCanvasPublicationDemand(db, applied),
      "cross-public proof missing",
    );
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(true);
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
    await runCanvasSyncDrainLane(db);
    const [binding] = await db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.documentId, actualSource.library.id));
    const actualBinding = must(binding, "actual publication binding missing");
    const grantedReason = must(
      (await readCanvasAccessEntitlements(db, actualBinding)).reasons.find(
        (reason) => reason.publication?.request.id === id,
      ),
      "exact cross-public publication access reason missing",
    );
    expect(grantedReason.grant).toBe(true);
    expect(grantedReason.channel.id).toBe(proof.association.destination.id);
    expect(grantedReason.principal).toEqual(proof.request.snapshot.principal);
    expect(grantedReason.publication?.request).toEqual(proof.request);
    expect(grantedReason.publication?.demand.publicationRequestId).toBe(id);
    expect(grantedReason.publication?.demand.publicationRevisionId).toBe(
      applied.publicationRevisionId,
    );

    // Publication authority follows the selected destination and document access.
    await db
      .update(taskChannels)
      .set({
        kind: "dm",
        privacy: "private",
        ownerUserId: actualSource.alice.userId,
        coordinates: {
          ...actualSource.source.coordinates,
          channel: "DALICE",
          ownerProviderUserId: "UALICE",
        },
      })
      .where(eq(taskChannels.id, actualSource.source.id));
    const retained = await effects();
    expect(await readCanvasPublicationDemand(db, applied)).not.toBeNull();
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(true);
    const entitlements = await readCanvasAccessEntitlements(db, actualBinding);
    expect(entitlements.desired).toContainEqual(proof.request.snapshot.principal);
    expect(await effects()).toEqual(retained);
    expectNoCanvasIo(fake);
  });

  it("confirms the selected immutable request once and replays without a second acceptance, demand, grant, or Canvas call", async () => {
    const { fixture, fake, deliver, open } = await setup();
    const { modal, select } = await open();
    const id = must(select.options[0], "choice missing").value;
    const submission = publicationSelection(modal, id);
    const [frozen] = await db
      .select()
      .from(slackCanvasPublishRequests)
      .where(eq(slackCanvasPublishRequests.id, id));
    await deliver(submission);
    const accepted = await effects();
    expect(accepted.reviews).toHaveLength(1);
    expect(accepted.reviews[0]).toMatchObject({
      decision: "accept",
      state: "committed",
      documentPublication: { provider: "slack", requestId: id },
      actorUserId: fixture.task.userId,
    });
    expect(accepted.requests[0]).toMatchObject({
      snapshot: frozen?.snapshot,
      consumedActorUserId: fixture.task.userId,
    });
    expect(accepted.requests[0]?.consumedAt).toBeInstanceOf(Date);
    expect(accepted.sync).toHaveLength(1);
    expect(accepted.sync[0]).toMatchObject({
      publicationRequestId: id,
      reason: "publish",
      access: true,
    });
    expect(accepted.sync[0]?.publicationRevisionId).toBeTruthy();
    await deliver(submission);
    expect(await effects()).toEqual(accepted);
    expectNoCanvasIo(fake);
  });

  it.each(["same_occurrence", "new_occurrence"] as const)(
    "returns the saved completed confirmation outcome after its signed capability expires (transport=%s)",
    async (transport) => {
      const { fixture, fake, open } = await setup();
      const { modal, select } = await open();
      const id = must(select.options[0], "confirmation choice missing").value;
      const payload = publicationSelection(modal, id);
      const original = must(
        normalizeSlackPress(fixture.slack.integration, payload),
        "confirmation did not normalize",
      );
      const target = must(
        original.occurrence.capabilityTarget,
        "signed confirmation target missing",
      );
      expect(verifyCapabilityTarget(target, await dueWorkClock.dueWorkTime(db))).toBe(true);
      const first = await admitAndProcessNow(original.occurrence, db);
      expect(first).toMatchObject({
        decision: "action",
        actionResult: { outcome: "accepted", replayed: false },
      });
      const accepted = await effects();
      expect(accepted.reviews).toHaveLength(1);
      expect(accepted.requests[0]?.consumedAt).toBeInstanceOf(Date);
      const beforeReceipts = await db.select().from(integrationReceipts);
      const canonical = must(
        beforeReceipts.find((row) => row.id === first.receiptId),
        "canonical confirmation receipt missing",
      );
      expect(canonical.actionKey).not.toBeNull();
      expect(canonical.actionResult).toEqual(first.actionResult);
      const replay =
        transport === "same_occurrence"
          ? original
          : must(
              normalizeSlackPress(fixture.slack.integration, publicationSelection(modal, id)),
              "new confirmation did not normalize",
            );
      expect(replay.occurrence.capabilityTarget).toEqual(target);
      expect(replay.occurrence.occurrenceId === original.occurrence.occurrenceId).toBe(
        transport === "same_occurrence",
      );
      const afterDeadline = new Date((target.exp + 1) * 1000);
      expect(target.exp).toBeLessThan(Math.floor(afterDeadline.getTime() / 1000));
      expect(target.exp * 1000).toBeLessThanOrEqual(
        must(accepted.requests[0], "consumed request missing").expiresAt.getTime(),
      );
      expect(verifyCapabilityTarget(target, afterDeadline)).toBe(false);
      const clock = vi
        .spyOn(dueWorkClock, "dueWorkTime")
        .mockImplementation((_db, now) => Promise.resolve(now ?? afterDeadline));
      try {
        const result = await admitAndProcessNow(replay.occurrence, db);
        expect(result).toMatchObject({ decision: "action", actionResult: first.actionResult });
        expect(result.actionResult).toEqual(canonical.actionResult);
        expect(await effects()).toEqual(accepted);
        const replayReceipts = await db.select().from(integrationReceipts);
        expect(replayReceipts.filter((row) => row.actionKey !== null)).toEqual(
          beforeReceipts.filter((row) => row.actionKey !== null),
        );
        expect(replayReceipts.find((row) => row.id === canonical.id)).toEqual(canonical);
        if (transport === "same_occurrence") {
          expect(result.receiptId).toBe(first.receiptId);
          expect(replayReceipts).toEqual(beforeReceipts);
        } else {
          expect(result.receiptId).not.toBe(first.receiptId);
          expect(replayReceipts).toHaveLength(beforeReceipts.length + 1);
          expect(replayReceipts.find((row) => row.id === result.receiptId)).toMatchObject({
            actionKey: null,
            decision: "action",
            reason: "already_applied",
            actionResult: canonical.actionResult,
          });
        }
        const repeat = await admitAndProcessNow(replay.occurrence, db);
        expect(repeat).toMatchObject({
          receiptId: result.receiptId,
          decision: "action",
          actionResult: canonical.actionResult,
        });
        expect(await db.select().from(integrationReceipts)).toEqual(replayReceipts);
        expect(await effects()).toEqual(accepted);
        expect(clock).toHaveBeenCalled();
        if (transport === "new_occurrence") {
          await db
            .delete(integrationInbox)
            .where(
              and(
                eq(integrationInbox.accountId, fixture.task.accountId),
                eq(integrationInbox.connectionKey, fixture.slack.integration.id),
                eq(integrationInbox.occurrenceId, replay.occurrence.occurrenceId),
              ),
            );
          expect(await admitAndProcessNow(replay.occurrence, db)).toMatchObject({
            decision: "refused",
            actionResult: null,
          });
          expect(await db.select().from(integrationReceipts)).toEqual(replayReceipts);
          expect(await effects()).toEqual(accepted);
        }
      } finally {
        clock.mockRestore();
      }
      expectNoCanvasIo(fake);
    },
  );

  it("returns the saved pending provider-application outcome after signed confirmation expiry for same and distinct transport retries", async () => {
    const { fixture, fake, open } = await setup(false, {
      provider: true,
      publicChannelId: "CREVIEW",
    });
    const { modal, select } = await open();
    const id = must(select.options[0], "provider publication choice missing").value;
    const original = must(
      normalizeSlackPress(fixture.slack.integration, publicationSelection(modal, id)),
      "provider confirmation did not normalize",
    );
    const target = must(original.occurrence.capabilityTarget, "provider signed target missing");
    expect(verifyCapabilityTarget(target, await dueWorkClock.dueWorkTime(db))).toBe(true);
    const first = await admitAndProcessNow(original.occurrence, db);
    expect(first).toMatchObject({
      decision: "action",
      actionResult: { outcome: "document_application_pending", replayed: false },
    });
    const pending = await effects();
    const request = must(pending.requests[0], "consumed provider publication request missing");
    expect(request.consumedAt).toBeInstanceOf(Date);
    expect(request.consumedActorUserId).toBe(fixture.task.userId);
    expect(request.consumedCommandId).not.toBeNull();
    expect(pending.reviews).toHaveLength(1);
    expect(pending.reviews[0]).toMatchObject({
      state: "pending",
      decision: "accept",
      actorUserId: request.consumedActorUserId,
      commandId: request.consumedCommandId,
      documentPublication: { provider: "slack", requestId: id },
    });
    expect(pending.bindings).toHaveLength(1);
    expect(pending.bindings[0]?.origin).toBe("owned");
    expect(pending.bindings[0]?.currentObservationId).not.toBeNull();
    const queued = await db.select().from(taskEffects);
    const applications = queued.filter((effect) => effect.effectKind === "result_document_apply");
    expect(applications).toHaveLength(1);
    expect(applications[0]).toMatchObject({
      state: "pending",
      taskId: fixture.task.taskId,
      target: fixture.submitted.attemptId,
      payload: {
        attemptId: fixture.submitted.attemptId,
        repositoryMergeRequired: false,
        acceptance: { documentPublication: { provider: "slack", requestId: id } },
      },
    });
    const beforeReceipts = await db.select().from(integrationReceipts);
    const canonical = must(
      beforeReceipts.find((row) => row.id === first.receiptId),
      "provider action receipt missing",
    );
    expect(canonical.actionKey).not.toBeNull();
    expect(canonical.actionResult).toEqual({
      outcome: "document_application_pending",
      replayed: false,
    });
    const distinct = must(
      normalizeSlackPress(fixture.slack.integration, publicationSelection(modal, id)),
      "distinct provider confirmation did not normalize",
    );
    expect(distinct.occurrence.occurrenceId).not.toBe(original.occurrence.occurrenceId);
    expect(distinct.occurrence.capabilityTarget).toEqual(target);
    const afterDeadline = new Date((target.exp + 1) * 1000);
    expect(target.exp).toBeLessThan(Math.floor(afterDeadline.getTime() / 1000));
    expect(target.exp * 1000).toBeLessThanOrEqual(request.expiresAt.getTime());
    expect(verifyCapabilityTarget(target, afterDeadline)).toBe(false);
    const clock = vi
      .spyOn(dueWorkClock, "dueWorkTime")
      .mockImplementation((_db, now) => Promise.resolve(now ?? afterDeadline));
    try {
      const same = await admitAndProcessNow(original.occurrence, db);
      expect(same).toMatchObject({
        receiptId: canonical.id,
        decision: "action",
        actionResult: canonical.actionResult,
      });
      expect(await db.select().from(integrationReceipts)).toEqual(beforeReceipts);
      const replay = await admitAndProcessNow(distinct.occurrence, db);
      expect(replay).toMatchObject({ decision: "action", actionResult: canonical.actionResult });
      expect(replay.receiptId).not.toBe(canonical.id);
      const replayReceipts = await db.select().from(integrationReceipts);
      expect(replayReceipts).toHaveLength(beforeReceipts.length + 1);
      expect(replayReceipts.find((row) => row.id === replay.receiptId)).toMatchObject({
        actionKey: null,
        decision: "action",
        reason: "already_applied",
        actionResult: canonical.actionResult,
      });
      expect(await admitAndProcessNow(distinct.occurrence, db)).toMatchObject({
        receiptId: replay.receiptId,
        decision: "action",
        actionResult: canonical.actionResult,
      });
      expect(await db.select().from(integrationReceipts)).toEqual(replayReceipts);
      expect(replayReceipts.filter((row) => row.actionKey !== null)).toEqual(
        beforeReceipts.filter((row) => row.actionKey !== null),
      );
      expect(replayReceipts.find((row) => row.id === canonical.id)).toEqual(canonical);
      expect(await effects()).toEqual(pending);
      expect(await db.select().from(taskEffects)).toEqual(queued);
      expect(clock).toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
    expectNoCanvasIo(fake);
  });

  it("refuses an expired signed confirmation before first admission", async () => {
    const { fixture, fake, open } = await setup();
    const { modal, select } = await open();
    const id = must(select.options[0], "unconsumed choice missing").value;
    const press = must(
      normalizeSlackPress(fixture.slack.integration, publicationSelection(modal, id)),
      "unconsumed confirmation did not normalize",
    );
    const target = must(press.occurrence.capabilityTarget, "unconsumed signed target missing");
    const before = await effects();
    expect(before.requests[0]?.consumedAt).toBeNull();
    const afterDeadline = new Date((target.exp + 1) * 1000);
    expect(verifyCapabilityTarget(target, afterDeadline)).toBe(false);
    const clock = vi
      .spyOn(dueWorkClock, "dueWorkTime")
      .mockImplementation((_db, now) => Promise.resolve(now ?? afterDeadline));
    try {
      expect(await admitAndProcessNow(press.occurrence, db)).toMatchObject({
        decision: "refused",
        actionResult: null,
      });
      expect(await effects()).toEqual(before);
      expect(
        (await db.select().from(integrationReceipts)).filter(
          (row) => row.occurrenceId === press.occurrence.occurrenceId,
        ),
      ).toEqual([
        expect.objectContaining({ actionKey: null, actionResult: null, decision: "refused" }),
      ]);
    } finally {
      clock.mockRestore();
    }
    expectNoCanvasIo(fake);
  });

  it("does not disclose an expired completed confirmation outcome to forged, wrong-actor, changed-ref or changed-action presses", async () => {
    const { fixture, fake, open } = await setup();
    await mappedOtherMember(fixture, fake);
    const { modal, select } = await open();
    const id = must(select.options[0], "saved outcome choice missing").value;
    const original = must(
      normalizeSlackPress(fixture.slack.integration, publicationSelection(modal, id)),
      "original confirmation did not normalize",
    );
    const target = must(original.occurrence.capabilityTarget, "saved signed target missing");
    const first = await admitAndProcessNow(original.occurrence, db);
    expect(first).toMatchObject({ decision: "action", actionResult: { outcome: "accepted" } });
    const accepted = await effects();
    const beforeReceipts = await db.select().from(integrationReceipts);
    const metadata = z
      .object({ capability: z.string(), c: z.string(), threadTs: z.string().nullable() })
      .parse(JSON.parse(modal.private_metadata));
    const forged = `unc.press.v1.${Buffer.from(
      JSON.stringify({
        ...target,
        signature: `${target.signature}x`,
      }),
    ).toString("base64url")}`;
    const tamperedTarget = `unc.press.v1.${Buffer.from(
      JSON.stringify({
        ...target,
        targetId: `${fixture.card.id}:${randomUUID()}`,
      }),
    ).toString("base64url")}`;
    const changedAction = slackCapabilityValue({ ...target, kind: "result.publish" });
    const changedThread = {
      ...modal,
      private_metadata: JSON.stringify({ ...metadata, threadTs: "1700999999.999999" }),
    };
    const candidates = [
      publicationSelection(
        { ...modal, private_metadata: JSON.stringify({ ...metadata, capability: forged }) },
        id,
      ),
      publicationSelection(
        { ...modal, private_metadata: JSON.stringify({ ...metadata, capability: tamperedTarget }) },
        id,
      ),
      { ...publicationSelection(modal, id), user: { id: "UOTHER" } },
      publicationSelection(modal, randomUUID()),
      publicationSelection(
        { ...modal, private_metadata: JSON.stringify({ ...metadata, capability: changedAction }) },
        id,
      ),
      publicationSelection(changedThread, id),
    ];
    const afterDeadline = new Date((target.exp + 1) * 1000);
    expect(verifyCapabilityTarget(target, afterDeadline)).toBe(false);
    const clock = vi
      .spyOn(dueWorkClock, "dueWorkTime")
      .mockImplementation((_db, now) => Promise.resolve(now ?? afterDeadline));
    try {
      for (const payload of candidates) {
        const press = must(
          normalizeSlackPress(fixture.slack.integration, payload),
          "negative confirmation did not normalize",
        );
        expect(await admitAndProcessNow(press.occurrence, db)).toMatchObject({
          decision: "refused",
          actionResult: null,
        });
        expect(await effects()).toEqual(accepted);
        expect(
          (await db.select().from(integrationReceipts)).filter((row) => row.actionKey !== null),
        ).toEqual(beforeReceipts.filter((row) => row.actionKey !== null));
      }
    } finally {
      clock.mockRestore();
    }
    expectNoCanvasIo(fake);
  });

  it.each([
    "wrong_actor",
    "nonmember",
    "copied_thread",
    "installation",
    "projection",
    "generation",
    "opening_nonce",
    "stale_attempt",
    "expired_choice",
  ] as const)("fails closed on %s before confirmation side effects", async (failure) => {
    const { fixture, fake, deliver, open } = await setup();
    const { modal, select } = await open();
    const id = must(select.options[0], "choice missing").value;
    const payload = publicationSelection(modal, id);
    if (failure === "wrong_actor") {
      await mappedOtherMember(fixture, fake);
      payload.user = { id: "UOTHER" };
    }
    if (failure === "nonmember")
      await db
        .delete(members)
        .where(
          and(
            eq(members.organizationId, fixture.task.accountId),
            eq(members.userId, fixture.task.userId),
          ),
        );
    if (failure === "stale_attempt")
      await db
        .update(resultAttempts)
        .set({ state: "invalidated" })
        .where(eq(resultAttempts.id, fixture.submitted.attemptId));
    if (failure === "expired_choice")
      await db
        .update(slackCanvasPublishRequests)
        .set({ expiresAt: new Date(0) })
        .where(eq(slackCanvasPublishRequests.id, id));
    if (["copied_thread", "projection", "generation", "opening_nonce"].includes(failure)) {
      const metadata = z
        .object({ capability: z.string(), c: z.string(), threadTs: z.string() })
        .parse(JSON.parse(modal.private_metadata));
      if (failure === "copied_thread") metadata.threadTs = "1700000000.999999";
      else {
        const target = must(
          parseSlackCapabilityValue(metadata.capability),
          "confirm capability missing",
        );
        metadata.capability = slackCapabilityValue({
          kind: target.kind,
          taskId: target.taskId,
          exp: target.exp,
          generation: failure === "generation" ? target.generation + 1 : target.generation,
          targetId:
            failure === "projection"
              ? `${randomUUID()}:${target.targetId.split(":")[1]}`
              : failure === "opening_nonce"
                ? `${fixture.card.id}:another-opening`
                : target.targetId,
        });
      }
      if (!payload.view || !isJsonObject(payload.view)) throw new Error("submission view missing");
      payload.view.private_metadata = JSON.stringify(metadata);
    }
    const before = await effects();
    const installation =
      failure === "installation"
        ? await seedSlackAccountIntegration(db, fixture.task, { externalWorkspaceId: "T_OTHER" })
        : fixture.slack.integration;
    await deliver(payload, installation);
    expect(await effects()).toEqual(before);
    expectNoCanvasIo(fake);
  });

  it.each([
    "wrong_actor",
    "nonmember",
    "copied_thread",
    "installation",
    "projection",
    "generation",
    "stale_attempt",
  ] as const)(
    "does not even prepare publication drafts when the rendered opening has %s",
    async (failure) => {
      const { fixture, fake, deliver } = await setup(failure === "wrong_actor");
      const rendered = renderedCapability(fake, "result.publish");
      const target = must(parseSlackCapabilityValue(rendered), "opening target missing");
      const payload = cardPress(fixture, rendered);
      if (failure === "wrong_actor") {
        await mappedOtherMember(fixture, fake);
        payload.user = { id: "UOTHER" };
      }
      if (failure === "nonmember")
        await db
          .delete(members)
          .where(
            and(
              eq(members.organizationId, fixture.task.accountId),
              eq(members.userId, fixture.task.userId),
            ),
          );
      if (failure === "copied_thread")
        payload.message = {
          ts: fixture.card.messageTs,
          thread_ts: "1700000000.999999",
        };
      if (failure === "stale_attempt")
        await db
          .update(resultAttempts)
          .set({ state: "invalidated" })
          .where(eq(resultAttempts.id, fixture.submitted.attemptId));
      if (failure === "projection" || failure === "generation")
        payload.actions = [
          {
            action_id: slackCapabilityActionId(target.kind),
            action_ts: randomUUID(),
            value: slackCapabilityValue({
              kind: target.kind,
              taskId: target.taskId,
              exp: target.exp,
              targetId: failure === "projection" ? randomUUID() : target.targetId,
              generation: target.generation + (failure === "generation" ? 1 : 0),
            }),
          },
        ];
      const installation =
        failure === "installation"
          ? await seedSlackAccountIntegration(db, fixture.task, { externalWorkspaceId: "T_OTHER" })
          : fixture.slack.integration;
      const before = await effects();
      await deliver(payload, installation);
      expect(await effects()).toEqual(before);
      expect(fake.callsTo("views.open")).toEqual([]);
      expectNoCanvasIo(fake);
    },
  );

  it("rejects a different destination under the same confirmed modal command instead of selecting the latest request", async () => {
    const { fixture, deliver, open } = await setup(true);
    await addDestination(fixture);
    const { modal, select } = await open();
    const requests = await db.select().from(slackCanvasPublishRequests);
    const privateChoice = must(
      requests.find((row) => row.selectedDestinationTaskChannelId === fixture.card.channelId),
      "private choice missing",
    );
    const other = must(
      select.options.find((option) => option.value !== privateChoice.id),
      "other choice missing",
    );
    await deliver(publicationSelection(modal, privateChoice.id));
    const before = await effects();
    await deliver(publicationSelection(modal, other.value));
    expect(await effects()).toEqual(before);
    expect(
      (await db.select().from(slackCanvasPublishRequests)).find((row) => row.id === other.value)
        ?.consumedAt,
    ).toBeNull();
  });

  it("refuses an embed-prepared selection in a real card modal without consuming either surface's draft", async () => {
    const { fixture, deliver, open } = await setup();
    const { modal } = await open();
    const token = await mintReviewToken(db, fixture);
    const prepared = await actWithSlackReviewPublicationCapability(db, token, {
      action: "prepare",
      provider: "slack",
      requestNonce: "different-embed-opening",
    });
    if (!("choices" in prepared) || !prepared.choices[0]) throw new Error("embed choice missing");
    const before = await effects();
    await deliver(publicationSelection(modal, prepared.choices[0].documentPublication.requestId));
    expect(await effects()).toEqual(before);
  });

  it("publishes from a no-origin DM card using its authenticated surface and explicit destination", async () => {
    const { fixture, fake, deliver, open } = await setup(true);
    const [source] = await db
      .select()
      .from(taskChannels)
      .where(eq(taskChannels.id, fixture.card.channelId));
    const sourceChannel = must(source, "delivered private card source missing");
    expect(fixture.card.messageTs).toBeTruthy();
    expect(sourceChannel).toMatchObject({
      taskId: fixture.task.taskId,
      privacy: "private",
      ownerUserId: fixture.task.userId,
      status: "active",
      coordinates: {
        installationId: fixture.slack.integration.id,
        channel: "D_REVIEW",
        ownerProviderUserId: REVIEWER_SLACK_USER,
      },
    });
    await db
      .update(tasks)
      .set({ integrationOriginChannelKey: null, automaticResultChannelKey: null })
      .where(eq(tasks.id, fixture.task.taskId));
    const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.task.taskId));
    expect(task).toMatchObject({
      integrationOriginChannelKey: null,
      automaticResultChannelKey: null,
    });
    const destination = await addDestination(fixture);
    const forged = cardPress(fixture, renderedCapability(fake, "result.publish", fixture.card.id));
    forged.channel = { id: "C_OTHER" };
    const beforeForgedOpening = await effects();
    await deliver(forged);
    expect(await effects()).toEqual(beforeForgedOpening);
    expect(fake.callsTo("views.open")).toEqual([]);
    expectNoCanvasIo(fake);

    const { modal, select } = await open();
    expect(select.initial_option).toBeUndefined();
    const requests = await db.select().from(slackCanvasPublishRequests);
    expect(requests).toHaveLength(2);
    expect(new Set(requests.map((request) => request.id)).size).toBe(2);
    expect(select.options.map((option) => option.value).sort()).toEqual(
      requests.map((request) => request.id).sort(),
    );
    expect(requests.map((request) => request.selectedDestinationTaskChannelId).sort()).toEqual(
      [fixture.card.channelId, destination.id].sort(),
    );
    for (const request of requests) {
      expect(request.snapshot.surface).toMatchObject({
        kind: "card",
        projectionId: fixture.card.id,
      });
      expect(request.snapshot).not.toHaveProperty("source");
      expect(request.snapshot).not.toHaveProperty("originalOwner");
      expect(request.consumedAt).toBeNull();
      expect(request.consumedCommandId).toBeNull();
      expect(request.consumedActorUserId).toBeNull();
    }
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
    const prepared = await effects();
    expect(prepared.requests).toEqual(requests);
    expect(prepared.reviews).toEqual([]);
    expect(prepared.sync).toEqual([]);
    expect(prepared.grants).toEqual([]);
    expect(prepared.bindings).toEqual([]);
    for (const request of requests) {
      expect(request.snapshot.documents).toHaveLength(1);
      const target = must(request.snapshot.documents[0], "frozen proposed document missing");
      expect(
        prepared.documents.find((document) => document.id === target.documentId)?.revision,
      ).toBeNull();
    }
    expect(prepared.associations).toHaveLength(2);
    expect(new Set(prepared.associations.map((association) => association.id)).size).toBe(2);
    expect(
      [...prepared.associations]
        .map(({ id, createdAt, ...association }) => {
          expect(typeof id).toBe("string");
          expect(createdAt).toBeInstanceOf(Date);
          return association;
        })
        .sort((left, right) => left.requestId.localeCompare(right.requestId)),
    ).toEqual(
      requests
        .flatMap((request) =>
          request.snapshot.documents.map((document) => ({
            requestId: request.id,
            accountId: fixture.task.accountId,
            hostTaskId: fixture.task.taskId,
            actorUserId: fixture.task.userId,
            documentId: document.documentId,
            documentProjectId: document.documentProjectId,
            documentOwnerTaskId: document.documentOwnerTaskId,
            lineageId: document.lineageId,
            providerScopeId: document.providerScopeId,
            installation: document.installation,
            destination: request.snapshot.destination,
            principal: request.snapshot.principal,
            linkReceipt: null,
            refusalCode: null,
            appliedRevisionId: null,
            bindingId: null,
            bindingGeneration: null,
            materializedAt: null,
          })),
        )
        .sort((left, right) => left.requestId.localeCompare(right.requestId)),
    );
    const selected = must(
      requests.find((request) => request.selectedDestinationTaskChannelId === destination.id),
      "explicit public destination choice missing",
    );
    expect(select.options.some((option) => option.value === selected.id)).toBe(true);
    await deliver(publicationSelection(modal, selected.id));
    const accepted = await effects();
    expect(accepted.reviews).toHaveLength(1);
    expect(accepted.requests.map((request) => request.id).sort()).toEqual(
      requests.map((request) => request.id).sort(),
    );
    expect(accepted.requests.filter((request) => request.consumedAt !== null)).toHaveLength(1);
    const consumed = must(
      accepted.requests.find((request) => request.id === selected.id),
      "selected consumed request missing",
    );
    expect(typeof consumed.consumedCommandId).toBe("string");
    expect(consumed).toEqual({
      ...selected,
      consumedCommandId: consumed.consumedCommandId,
      consumedActorUserId: fixture.task.userId,
      consumedAt: consumed.consumedAt,
    });
    expect(consumed.consumedAt).toBeInstanceOf(Date);
    expect(accepted.grants).toEqual([]);
    expect(
      [...accepted.associations].sort((a, b) => a.requestId.localeCompare(b.requestId)),
    ).toEqual([...prepared.associations].sort((a, b) => a.requestId.localeCompare(b.requestId)));
    for (const unselected of requests.filter((request) => request.id !== selected.id))
      expect(accepted.requests.find((request) => request.id === unselected.id)).toEqual(unselected);
    expect(accepted.sync).toHaveLength(1);
    const demand = must(accepted.sync[0], "actual applied publication demand missing");
    const appliedDocument = must(
      accepted.documents.find((document) => document.id === demand.documentId),
      "actual applied publication document missing",
    );
    expect(demand).toMatchObject({
      publicationRequestId: selected.id,
      publicationRevisionId: appliedDocument.revision,
      hostTaskId: fixture.task.taskId,
      reason: "publish",
      access: true,
    });
    expect(demand.publicationRevisionId).toBeTruthy();
    const selectedAssociation = must(
      accepted.associations.find(
        (association) =>
          association.requestId === selected.id && association.documentId === demand.documentId,
      ),
      "exact selected association missing",
    );
    const proof = must(await readCanvasPublicationDemand(db, demand), "consumed proof missing");
    expect(proof.association).toEqual(selectedAssociation);
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(true);

    await db
      .update(taskChannels)
      .set({ status: "closed" })
      .where(eq(taskChannels.id, sourceChannel.id));
    expect(await readCanvasPublicationDemand(db, demand)).toEqual(proof);
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(true);
    expect(await effects()).toEqual(accepted);
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, destination.id)))[0]?.status,
    ).toBe("active");
    expectNoCanvasIo(fake);
  });

  it("requires an explicit frozen destination for no-origin web Publish without inventing source or consent", async () => {
    const { fixture, fake } = await setup();
    await db
      .update(tasks)
      .set({ integrationOriginChannelKey: null, automaticResultChannelKey: null })
      .where(eq(tasks.id, fixture.task.taskId));
    const [task] = await db.select().from(tasks).where(eq(tasks.id, fixture.task.taskId));
    expect(task).toMatchObject({
      integrationOriginChannelKey: null,
      automaticResultChannelKey: null,
    });
    const destination = await addDestination(fixture);
    const choices = await prepareResultDocumentPublicationChoices(db, "slack", {
      taskId: fixture.task.taskId,
      resultId: fixture.submitted.resultId,
      attemptId: fixture.submitted.attemptId,
      authenticatedSurface: { kind: "web", actorUserId: fixture.task.userId },
      requestNonce: "no-origin-web-publication-opening",
    });
    expect(choices).toHaveLength(2);
    const requests = await db.select().from(slackCanvasPublishRequests);
    expect(requests).toHaveLength(2);
    expect(new Set(choices.map((choice) => choice.documentPublication.requestId)).size).toBe(2);
    expect(new Set(requests.map((request) => request.id)).size).toBe(2);
    expect(choices.map((choice) => choice.documentPublication.requestId).sort()).toEqual(
      requests.map((request) => request.id).sort(),
    );
    expect(requests.map((request) => request.selectedDestinationTaskChannelId).sort()).toEqual(
      [fixture.card.channelId, destination.id].sort(),
    );
    for (const request of requests) {
      expect(request.snapshot.surface).toEqual({ kind: "web", actorUserId: fixture.task.userId });
      expect(request.consumedAt).toBeNull();
      expect(request.consumedCommandId).toBeNull();
      expect(request.consumedActorUserId).toBeNull();
    }
    const prepared = await effects();
    expect(prepared.reviews).toEqual([]);
    expect(prepared.sync).toEqual([]);
    expect(prepared.requests).toEqual(requests);
    expect(prepared.grants).toEqual([]);
    expect(prepared.bindings).toEqual([]);
    for (const request of requests) {
      expect(request.snapshot.documents).toHaveLength(1);
      const target = must(request.snapshot.documents[0], "frozen proposed document missing");
      expect(
        prepared.documents.find((document) => document.id === target.documentId)?.revision,
      ).toBeNull();
    }
    expect(prepared.associations).toHaveLength(2);
    expect(new Set(prepared.associations.map((association) => association.id)).size).toBe(2);
    expect(
      [...prepared.associations]
        .map(({ id, createdAt, ...association }) => {
          expect(typeof id).toBe("string");
          expect(createdAt).toBeInstanceOf(Date);
          return association;
        })
        .sort((left, right) => left.requestId.localeCompare(right.requestId)),
    ).toEqual(
      requests
        .flatMap((request) =>
          request.snapshot.documents.map((document) => ({
            requestId: request.id,
            accountId: fixture.task.accountId,
            hostTaskId: fixture.task.taskId,
            actorUserId: fixture.task.userId,
            documentId: document.documentId,
            documentProjectId: document.documentProjectId,
            documentOwnerTaskId: document.documentOwnerTaskId,
            lineageId: document.lineageId,
            providerScopeId: document.providerScopeId,
            installation: document.installation,
            destination: request.snapshot.destination,
            principal: request.snapshot.principal,
            linkReceipt: null,
            refusalCode: null,
            appliedRevisionId: null,
            bindingId: null,
            bindingGeneration: null,
            materializedAt: null,
          })),
        )
        .sort((left, right) => left.requestId.localeCompare(right.requestId)),
    );
    const selected = must(
      requests.find((request) => request.selectedDestinationTaskChannelId === destination.id),
      "explicit web destination choice missing",
    );
    const chosen = must(
      choices.find((choice) => choice.documentPublication.requestId === selected.id),
      "prepared web selection missing",
    );
    await acceptResultAttempt(db, {
      taskId: fixture.task.taskId,
      resultId: fixture.submitted.resultId,
      attemptId: fixture.submitted.attemptId,
      actor: { kind: "user", id: fixture.task.userId },
      decision: "accept",
      commandId: "no-origin-web-explicit-publish",
      documentPublication: chosen.documentPublication,
    });
    const accepted = await effects();
    expect(accepted.reviews).toHaveLength(1);
    expect(accepted.reviews[0]).toMatchObject({
      decision: "accept",
      state: "committed",
      documentPublication: chosen.documentPublication,
      actorUserId: fixture.task.userId,
    });
    expect(accepted.requests.map((request) => request.id).sort()).toEqual(
      requests.map((request) => request.id).sort(),
    );
    expect(accepted.requests.filter((request) => request.consumedAt !== null)).toHaveLength(1);
    const consumed = must(
      accepted.requests.find((request) => request.id === selected.id),
      "selected web request missing",
    );
    expect(typeof consumed.consumedCommandId).toBe("string");
    expect(consumed).toEqual({
      ...selected,
      consumedCommandId: consumed.consumedCommandId,
      consumedActorUserId: fixture.task.userId,
      consumedAt: consumed.consumedAt,
    });
    expect(consumed.consumedAt).toBeInstanceOf(Date);
    for (const unselected of requests.filter((request) => request.id !== selected.id))
      expect(accepted.requests.find((request) => request.id === unselected.id)).toEqual(unselected);
    expect(accepted.grants).toEqual([]);
    expect(accepted.associations).toEqual(prepared.associations);
    expect(accepted.sync).toHaveLength(1);
    const demand = must(accepted.sync[0], "explicit selected web demand missing");
    const appliedDocument = must(
      accepted.documents.find((document) => document.id === demand.documentId),
      "actual applied web publication document missing",
    );
    expect(demand).toMatchObject({
      publicationRequestId: selected.id,
      publicationRevisionId: appliedDocument.revision,
      hostTaskId: fixture.task.taskId,
      reason: "publish",
      access: true,
    });
    expect(demand.publicationRevisionId).toBeTruthy();
    const selectedAssociation = must(
      accepted.associations.find(
        (association) =>
          association.requestId === selected.id && association.documentId === demand.documentId,
      ),
      "exact selected association missing",
    );
    const proof = must(await readCanvasPublicationDemand(db, demand), "selected web proof missing");
    expect(proof.association.destination.id).toBe(destination.id);
    expect(proof.association).toEqual(selectedAssociation);
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(true);

    await db
      .update(taskChannels)
      .set({ status: "closed" })
      .where(eq(taskChannels.id, destination.id));
    expect(await readCanvasPublicationDemand(db, demand)).toEqual(proof);
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(false);
    expect(await effects()).toEqual(accepted);
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, fixture.card.channelId)))[0]
        ?.status,
    ).toBe("active");
    expectNoCanvasIo(fake);
  });

  it("keeps exact-revision Share independent of Canvas publication and attachment withdrawal", async () => {
    const { fixture, fake, deliver, open } = await setup(true);
    const destination = await addDestination(fixture);
    const independent = await db.transaction((tx) =>
      createDisclosureGrant(tx, {
        taskId: fixture.task.taskId,
        ownerUserId: fixture.task.userId,
        sourceChannelId: fixture.card.channelId,
        generation: 1,
        purpose: "result",
        target: { kind: "result_attempt", id: fixture.submitted.attemptId, revision: "1" },
        coveredEntities: [],
        destinationChannelIds: [destination.id],
        idempotencyKey: "independent-immutable-result-share",
      }),
    );
    expect(independent.scope).toEqual({ kind: "exact_revision" });
    const { modal } = await open();
    const selected = must(
      (await db.select().from(slackCanvasPublishRequests)).find(
        (r) => r.selectedDestinationTaskChannelId === destination.id,
      ),
      "selected destination missing",
    );
    await deliver(publicationSelection(modal, selected.id));
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([independent]);
    const exactDemand = must(
      (
        await db
          .select()
          .from(canvasSyncRequests)
          .where(eq(canvasSyncRequests.publicationRequestId, selected.id))
      )[0],
      "publication demand missing",
    );
    const proof = must(
      await readCanvasPublicationDemand(db, exactDemand),
      "publication proof missing",
    );
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(true);
    expect(
      await readResultDocumentPublicationControls(db, {
        taskId: fixture.task.taskId,
        actorUserId: fixture.task.userId,
        publication: { provider: "slack", requestId: selected.id },
      }),
    ).toEqual({ canRetry: false, failureReason: null });
    await db
      .update(taskChannels)
      .set({ status: "closed" })
      .where(eq(taskChannels.id, destination.id));
    expect(await canvasPublicationDemandAuthorityCurrent(db, proof)).toBe(false);
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([independent]);
    expectNoCanvasIo(fake);
  });

  it("standalone retry requeues only the refused frozen revision without changing audience or consent", async () => {
    const { fixture, fake, deliver, open } = await setup();
    const { modal, select } = await open();
    const requestId = must(select.options[0], "choice missing").value;
    const token = await mintReviewToken(db, fixture);
    await deliver(publicationSelection(modal, requestId));
    const [demand] = await db
      .select()
      .from(canvasSyncRequests)
      .where(eq(canvasSyncRequests.publicationRequestId, requestId));
    const exactDemand = must(demand, "publication demand missing");
    // A refused worker settlement retains revision identity, without a remote link receipt.
    await db
      .update(slackCanvasPublicationDocuments)
      .set({
        appliedRevisionId: exactDemand.publicationRevisionId,
        refusalCode: "incompatible_canvas_binding",
      })
      .where(eq(slackCanvasPublicationDocuments.requestId, requestId));
    const documentPublication = { provider: "slack", requestId };
    const controls = await actWithSlackReviewPublicationCapability(db, token, {
      action: "controls",
      documentPublication,
    });
    expect(controls).toEqual({
      canRetry: true,
      failureReason: "incompatible_canvas_binding",
    });
    const requests = await db.select().from(slackCanvasPublishRequests);
    const reviews = await db.select().from(resultReviews);
    const grants = await db.select().from(integrationDisclosureGrants);
    expect(
      await actWithSlackReviewPublicationCapability(db, token, {
        action: "retry",
        documentPublication,
      }),
    ).toEqual({ requeuedDocuments: 1 });
    const demands = await db
      .select()
      .from(canvasSyncRequests)
      .where(eq(canvasSyncRequests.publicationRequestId, requestId));
    expect(demands).toHaveLength(2);
    expect(
      demands.every(
        (row) => row.publicationRevisionId === exactDemand.publicationRevisionId && row.access,
      ),
    ).toBe(true);
    expect(await db.select().from(slackCanvasPublishRequests)).toEqual(requests);
    expect(await db.select().from(resultReviews)).toEqual(reviews);
    expect(await db.select().from(integrationDisclosureGrants)).toEqual(grants);
    expect(
      await actWithSlackReviewPublicationCapability(db, token, {
        action: "retry",
        documentPublication,
      }),
    ).toEqual({ requeuedDocuments: 0 });
    expectNoCanvasIo(fake);
  });

  it("ordinary rendered Accept never consumes an opened publication draft or creates live sharing", async () => {
    const { fixture, fake, deliver, open } = await setup();
    await open();
    await deliver(cardPress(fixture, renderedCapability(fake, "result.accept")));
    expect(await db.select().from(resultReviews)).toMatchObject([
      { decision: "accept", state: "committed", documentPublication: null },
    ]);
    expect(
      (await db.select().from(slackCanvasPublishRequests)).every((row) => row.consumedAt === null),
    ).toBe(true);
    expect(await db.select().from(canvasSyncRequests)).toEqual([]);
    expect(await db.select().from(integrationDisclosureGrants)).toEqual([]);
    expectNoCanvasIo(fake);
  });
});
