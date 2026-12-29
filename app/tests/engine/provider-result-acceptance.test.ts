import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { browserCommandRequestHash } from "@/server/task-state/command-outcome";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { must } from "../helpers/assert";
import {
  raiseTestNotification,
  raiseTestMergeBlockedNotification,
  subscribeTestNotifications,
  notificationRow,
} from "../helpers/notifications";
import { seedPendingDecisionFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE } from "@/lib/result-command-attempt";
import { and, eq, asc, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { parseDocumentTaskRefSource } from "@/lib/unc-ref";
import {
  documentBindings,
  documentKinds,
  documentObservations,
  documentProposals,
  documents,
  events,
  integrationEntities,
  resultAttempts,
  resultItems,
  resultReviews,
  taskEffects,
  taskResults,
  slackCanvasPublishRequests,
  canvasSyncRequests,
  documentChangelog,
  documentRevisions,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
  updateDocumentProposal,
} from "@/server/engine/document-proposals";
import { createDocumentAsHuman } from "@/server/engine/documents";
import {
  handleResultDocumentApplyEffect,
  prepareProviderResultDocumentApplicationInTransaction,
} from "@/server/engine/results/provider-document-application";
import {
  acceptResultAttempt,
  maybeAutoAcceptResultAttempt,
  requestResultChangesAs,
} from "@/server/engine/results/review";
import { submitResult } from "@/server/engine/results/service";
import { claimEffects } from "@/server/task-state/effects/claim";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";
import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import { RESULT_DOCUMENT_LIBRARY_MOVE_RATIONALE } from "@/server/engine/results/document-application";
import { prepareResultDocumentPublicationChoices } from "@/server/engine/results/document-publication";
import { createTaskWithLifecycle } from "@/server/task-state/create";

describe("provider-result-document-application", () => {
  describe("provider Result document application contract", () => {
    let cleanup: (() => Promise<void>) | undefined;

    afterEach(async () => cleanup?.());

    it("freezes ordered provider proposal ownership in one start event and leased effect", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 2412,
        taskSlug: "provider-proposal-application",
        withWorker: false,
      });
      const document = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "task",
          taskId: scaffold.taskId,
          title: "Provider runbook",
          kind: "general",
          body: "Base content.",
          rationale: "Create the provider proposal base.",
        },
      );
      const integration = await seedSlackIntegration(db, scaffold);
      const entityId = ulid();
      await db.insert(integrationEntities).values({
        id: entityId,
        accountId: scaffold.accountId,
        providerScopeId: integration.providerScopeId,
        accountIntegrationId: integration.integration.id,
        entityKind: "document",
        externalId: "F_PROVIDER_RESULT_APPLICATION",
      });
      const bindingId = ulid();
      await db.insert(documentBindings).values({
        id: bindingId,
        accountId: scaffold.accountId,
        projectId: scaffold.projectId,
        documentId: document.id,
        accountIntegrationId: integration.integration.id,
        providerScopeId: integration.providerScopeId,
        integrationEntityId: entityId,
        projectIntegrationId: integration.binding.id,
        creationProvenance: "provider Result application fixture",
        createdByUserId: scaffold.userId,
      });
      const observationId = ulid();
      await db.insert(documentObservations).values({
        id: observationId,
        projectId: scaffold.projectId,
        number: 24_012,
        bindingId,
        documentId: document.id,
        documentRevisionId: document.revision.id,
        providerRevisionToken: "provider-result-base",
        cause: "fixture",
        observedAt: new Date("2026-09-17T00:00:00Z"),
        verifiedCurrentAt: new Date("2026-09-17T00:00:01Z"),
        availability: "available",
      });
      await db
        .update(documentBindings)
        .set({ currentObservationId: observationId })
        .where(eq(documentBindings.id, bindingId));
      const session = buildMcpSession(scaffold, "coordinator");
      const proposed = await updateDocumentProposal(
        db,
        session,
        {
          ref: document.resultRef,
          body: "Provider-approved content.",
          rationale: "Apply the reviewed provider edit.",
        },
        documentProposalMutationCommand(session, "update_document", 1),
      );
      const parsed = parseDocumentTaskRefSource(proposed.result_ref);
      if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
      const [proposal] = await db
        .select()
        .from(documentProposals)
        .where(
          and(
            eq(documentProposals.documentId, document.id),
            eq(documentProposals.number, parsed.proposal),
          ),
        );
      if (!proposal) throw new Error("proposal missing");
      const submitted = await seedSubmittedResult(db, scaffold.taskId, "Apply provider proposal");
      await db.insert(resultItems).values({
        id: ulid(),
        projectId: scaffold.projectId,
        attemptId: submitted.attemptId,
        position: 0,
        registeredType: "document_proposal",
        role: "primary",
        title: proposal.title,
        displayMetadata: { document: proposed.result_ref },
        documentId: document.id,
        documentProposalId: proposal.id,
      });

      const acceptance = {
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user" as const, id: scaffold.userId },
        decision: "accept" as const,
        commandId: "provider-proposal-application",
      };
      const effect = await db.transaction((tx) =>
        prepareProviderResultDocumentApplicationInTransaction(tx, {
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          eventSource: "user",
          eventAgentId: null,
          acceptance,
          acceptanceRequestHash: browserCommandRequestHash(acceptance),
        }),
      );
      const replay = await db.transaction((tx) =>
        prepareProviderResultDocumentApplicationInTransaction(tx, {
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          eventSource: "user",
          eventAgentId: null,
          acceptance,
          acceptanceRequestHash: browserCommandRequestHash(acceptance),
        }),
      );

      expect(replay.id).toBe(effect.id);
      expect(effect).toMatchObject({
        taskId: scaffold.taskId,
        effectKind: "result_document_apply",
        target: submitted.attemptId,
        state: "pending",
        payload: {
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          proposalIds: [proposal.id],
          providerProposalIds: [proposal.id],
          repositoryMergeRequired: false,
        },
      });
      expect(
        (await db.select().from(events)).filter(
          (event) => event.eventType === "ResultDocumentApplicationStarted",
        ),
      ).toHaveLength(1);
      expect(await db.select().from(taskEffects)).toHaveLength(1);
      expect(await db.select({ state: resultAttempts.state }).from(resultAttempts)).toContainEqual({
        state: "submitted",
      });
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .where(eq(documentProposals.id, proposal.id)),
      ).toEqual([{ state: "pending" }]);
      await expect(
        requestResultChangesAs(db, {
          taskId: scaffold.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actor: { kind: "user", id: scaffold.userId },
          feedback: "Reject while the provider write is pending.",
          commandId: "reject-provider-application",
        }),
      ).rejects.toThrow(RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE);
      await db
        .update(taskEffects)
        .set({
          state: "leased",
          leaseToken: "provider-application-lease",
          leaseExpiresAt: new Date(Date.now() + 60_000),
        })
        .where(eq(taskEffects.id, effect.id));
      await expect(
        requestResultChangesAs(db, {
          taskId: scaffold.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actor: { kind: "user", id: scaffold.userId },
          feedback: "Reject while the provider write is leased.",
          commandId: "reject-leased-provider-application",
        }),
      ).rejects.toThrow(RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE);
      await db
        .update(taskEffects)
        .set({
          state: "ambiguous",
          leaseToken: null,
          leaseExpiresAt: null,
          ambiguousAt: new Date(),
        })
        .where(eq(taskEffects.id, effect.id));
      await expect(
        requestResultChangesAs(db, {
          taskId: scaffold.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actor: { kind: "user", id: scaffold.userId },
          feedback: "Reject while the provider write outcome is ambiguous.",
          commandId: "reject-ambiguous-provider-application",
        }),
      ).rejects.toThrow(RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE);
      expect(await db.select().from(resultReviews)).toHaveLength(0);
    });

    it("atomically applies provider kind metadata and native content before accepting", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 2413,
        taskSlug: "mixed-provider-native",
        withWorker: false,
      });
      const subscriber = subscribeTestNotifications(scaffold);
      cleanup = async () => {
        subscriber.close();
        await destroyTestDatabase(pglite);
      };
      await db.insert(documentKinds).values({
        id: ulid(),
        projectId: scaffold.projectId,
        name: "runbook",
        description: "Operational runbook",
      });
      const providerDocument = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "task",
          taskId: scaffold.taskId,
          title: "Provider runbook",
          kind: "general",
          body: "Provider content.",
          rationale: "Create the provider base.",
        },
      );
      const integration = await seedSlackIntegration(db, scaffold);
      const entityId = ulid();
      await db.insert(integrationEntities).values({
        id: entityId,
        accountId: scaffold.accountId,
        providerScopeId: integration.providerScopeId,
        accountIntegrationId: integration.integration.id,
        entityKind: "document",
        externalId: "F_MIXED_RESULT_APPLICATION",
      });
      const bindingId = ulid();
      await db.insert(documentBindings).values({
        id: bindingId,
        accountId: scaffold.accountId,
        projectId: scaffold.projectId,
        documentId: providerDocument.id,
        accountIntegrationId: integration.integration.id,
        providerScopeId: integration.providerScopeId,
        integrationEntityId: entityId,
        projectIntegrationId: integration.binding.id,
        creationProvenance: "mixed Result application fixture",
        createdByUserId: scaffold.userId,
      });
      const observationId = ulid();
      await db.insert(documentObservations).values({
        id: observationId,
        projectId: scaffold.projectId,
        number: 24_013,
        bindingId,
        documentId: providerDocument.id,
        documentRevisionId: providerDocument.revision.id,
        providerRevisionToken: "mixed-provider-base",
        cause: "fixture",
        observedAt: new Date("2026-09-17T00:00:00Z"),
        verifiedCurrentAt: new Date("2026-09-17T00:00:01Z"),
        availability: "available",
      });
      await db
        .update(documentBindings)
        .set({ currentObservationId: observationId })
        .where(eq(documentBindings.id, bindingId));
      const session = buildMcpSession(scaffold, "coordinator");
      const providerRef = await updateDocumentProposal(
        db,
        session,
        {
          ref: providerDocument.resultRef,
          kind: "runbook",
          rationale: "Classify the reviewed provider document.",
        },
        documentProposalMutationCommand(session, "update_document", 1),
      );
      const nativeRef = await createDocumentProposal(
        db,
        session,
        {
          title: "Native checklist",
          kind: "general",
          body: "Native content.",
          rationale: "Create the reviewed native document.",
        },
        documentProposalMutationCommand(session, "create_document", 2),
      );
      const submitted = await seedSubmittedResult(db, scaffold.taskId, "Apply mixed proposals");
      for (const [position, ref] of [providerRef.result_ref, nativeRef.result_ref].entries()) {
        const parsed = parseDocumentTaskRefSource(ref);
        if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
        const [source] = await db
          .select({ document: documents, proposal: documentProposals })
          .from(documents)
          .innerJoin(
            documentProposals,
            and(
              eq(documentProposals.documentId, documents.id),
              eq(documentProposals.number, parsed.proposal),
            ),
          )
          .where(
            and(
              eq(documents.seq, parsed.documentSequence),
              eq(documents.projectId, scaffold.projectId),
            ),
          );
        if (!source) throw new Error("proposal source missing");
        await db.insert(resultItems).values({
          id: ulid(),
          projectId: scaffold.projectId,
          attemptId: submitted.attemptId,
          position,
          registeredType: "document_proposal",
          role: "primary",
          title: source.proposal.title,
          displayMetadata: { document: ref },
          documentId: source.document.id,
          documentProposalId: source.proposal.id,
        });
      }

      const acceptance = {
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user" as const, id: scaffold.userId },
        decision: "accept" as const,
        commandId: "accept-mixed-document-proposals",
      };
      const round = await seedValidationRound(db, scaffold, {
        target: {
          targetKind: "result",
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
        },
        status: "settled",
        passes: [
          {
            kind: "result",
            status: "completed",
            requestedRoleId: scaffold.workerRoleId,
            requestedRoleSlug: "worker",
            purpose: "fresh",
            isReverification: false,
            requesterKind: "system",
          },
        ],
      });
      const validationId = must(round.passes[0]?.id, "validation pass");
      await seedPendingDecisionFinding(db, scaffold, {
        validationId,
        validatorAgentId: scaffold.coordinator.id,
      });
      const admissionCard = await raiseTestMergeBlockedNotification(db, scaffold, submitted);
      subscriber.clear();
      const first = await acceptResultAttempt(db, acceptance);
      expect((await notificationRow(db, admissionCard.id)).state).toBe("resolved");
      for (const frames of subscriber.clients)
        expect(
          frames.some(
            (frame) => frame.accountId === scaffold.accountId && frame.cards.length === 0,
          ),
        ).toBe(true);
      subscriber.clear();
      expect(first).toMatchObject({ kind: "document_application_pending" });
      // The same command resumes its own apply; a different command is refused.
      await expect(acceptResultAttempt(db, acceptance)).resolves.toEqual(first);
      await expect(
        acceptResultAttempt(db, { ...acceptance, commandId: "accept-mixed-document-proposals-2" }),
      ).rejects.toThrow(RESULT_DOCUMENT_APPLICATION_IN_PROGRESS_MESSAGE);
      const armedEffects = await db
        .select({ id: taskEffects.id, payload: taskEffects.payload })
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "result_document_apply"));
      expect(armedEffects).toHaveLength(1);
      const effectPayload = armedEffects[0]?.payload as JsonValue;
      expect(isJsonObject(effectPayload)).toBe(true);
      if (!isJsonObject(effectPayload)) throw new Error("effect payload missing");
      expect(effectPayload.acceptance).toMatchObject({ commandId: acceptance.commandId });
      expect(effectPayload.acceptanceRequestHash).toMatch(/^[0-9a-f]{64}$/);
      expect(
        await db
          .select({
            commandId: resultReviews.commandId,
            state: resultReviews.state,
          })
          .from(resultReviews),
      ).toEqual([{ commandId: acceptance.commandId, state: "pending" }]);

      await seedPendingDecisionFinding(db, scaffold, {
        validationId,
        validatorAgentId: scaffold.coordinator.id,
      });
      const finalizationCard = await raiseTestNotification(db, scaffold, {
        category: "taskReview",
        subjectRef: admissionCard.subjectRef,
      });
      subscriber.clear();
      const [lostEffect] = await claimEffects(db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!lostEffect) throw new Error("document application effect missing");
      await db
        .update(taskEffects)
        .set({ state: "pending", leaseToken: null, leaseExpiresAt: null })
        .where(eq(taskEffects.id, lostEffect.id));
      await expect(handleResultDocumentApplyEffect(db, lostEffect)).resolves.toEqual({
        outcome: "lost_lease",
      });
      expect((await notificationRow(db, finalizationCard.id)).state).toBe("pending");
      for (const frames of subscriber.clients) expect(frames).toEqual([]);
      expect(
        await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(eq(taskResults.id, submitted.resultId)),
      ).toEqual([{ state: "open" }]);
      expect(await db.select({ state: documentProposals.state }).from(documentProposals)).toEqual([
        { state: "pending" },
        { state: "pending" },
      ]);
      expect(await db.select({ state: resultReviews.state }).from(resultReviews)).toEqual([
        { state: "pending" },
      ]);
      expect(
        (await db.select().from(events)).filter((event) => event.eventType === "ResultAccepted"),
      ).toHaveLength(0);

      const [effect] = await claimEffects(db, {
        kinds: ["result_document_apply"],
        limit: 1,
      });
      if (!effect) throw new Error("reclaimed document application effect missing");
      await expect(handleResultDocumentApplyEffect(db, effect)).resolves.toEqual({
        outcome: "settled",
      });
      expect((await notificationRow(db, finalizationCard.id)).state).toBe("resolved");
      for (const frames of subscriber.clients)
        expect(
          frames.some(
            (frame) => frame.accountId === scaffold.accountId && frame.cards.length === 0,
          ),
        ).toBe(true);

      expect(
        await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(eq(taskResults.id, submitted.resultId)),
      ).toEqual([{ state: "accepted" }]);
      expect(
        await db
          .select({ state: documentProposals.state })
          .from(documentProposals)
          .orderBy(documentProposals.createdAt),
      ).toEqual([{ state: "applied" }, { state: "applied" }]);
      expect(
        await db
          .select({ kind: documents.kind, version: documents.version })
          .from(documents)
          .where(eq(documents.id, providerDocument.id)),
      ).toEqual([{ kind: "runbook", version: 2 }]);
      expect(
        await db
          .select({ state: taskEffects.state })
          .from(taskEffects)
          .where(eq(taskEffects.id, effect.id)),
      ).toEqual([{ state: "succeeded" }]);
      expect(
        (await db.select().from(events)).filter(
          (event) => event.eventType === "ResultDocumentProposalApplied",
        ),
      ).toHaveLength(2);
      expect(
        (await db.select().from(events)).filter((event) => event.eventType === "ResultAccepted"),
      ).toHaveLength(1);
      const [review] = await db.select().from(resultReviews);
      expect(review).toMatchObject({ commandId: acceptance.commandId, decision: "accept" });
      await expect(acceptResultAttempt(db, acceptance)).resolves.toEqual({
        reviewId: review?.id,
        decision: "accept",
        actionRevision: 1,
        replayed: true,
      });
      expect(await db.select().from(resultReviews)).toHaveLength(1);
      expect(
        (await db.select().from(events)).filter(
          (event) => event.eventType === "ResultDocumentProposalApplied",
        ),
      ).toHaveLength(2);
    });

    it("auto-accepts a scheduled Result through submit_result and defers to the document apply", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 2414,
        taskSlug: "scheduled-provider-proposal",
        taskStatus: "running",
        coordinatorState: "idle",
        withWorker: false,
      });
      await updateTaskPolicy(db, scaffold.taskId, {
        autonomous: true,
        deliveryCode: "not_required",
      });
      const document = await createDocumentAsHuman(
        db,
        { projectId: scaffold.projectId, userId: scaffold.userId },
        {
          placement: "task",
          taskId: scaffold.taskId,
          title: "Scheduled provider runbook",
          kind: "general",
          body: "Base content.",
          rationale: "Create the provider proposal base.",
        },
      );
      const integration = await seedSlackIntegration(db, scaffold);
      const entityId = ulid();
      await db.insert(integrationEntities).values({
        id: entityId,
        accountId: scaffold.accountId,
        providerScopeId: integration.providerScopeId,
        accountIntegrationId: integration.integration.id,
        entityKind: "document",
        externalId: "F_SCHEDULED_RESULT_APPLICATION",
      });
      const bindingId = ulid();
      await db.insert(documentBindings).values({
        id: bindingId,
        accountId: scaffold.accountId,
        projectId: scaffold.projectId,
        documentId: document.id,
        accountIntegrationId: integration.integration.id,
        providerScopeId: integration.providerScopeId,
        integrationEntityId: entityId,
        projectIntegrationId: integration.binding.id,
        creationProvenance: "scheduled Result application fixture",
        createdByUserId: scaffold.userId,
      });
      const observationId = ulid();
      await db.insert(documentObservations).values({
        id: observationId,
        projectId: scaffold.projectId,
        number: 24_014,
        bindingId,
        documentId: document.id,
        documentRevisionId: document.revision.id,
        providerRevisionToken: "scheduled-provider-base",
        cause: "fixture",
        observedAt: new Date("2026-09-17T00:00:00Z"),
        verifiedCurrentAt: new Date("2026-09-17T00:00:01Z"),
        availability: "available",
      });
      await db
        .update(documentBindings)
        .set({ currentObservationId: observationId })
        .where(eq(documentBindings.id, bindingId));
      const session = buildMcpSession(scaffold, "coordinator");
      const proposed = await updateDocumentProposal(
        db,
        session,
        {
          ref: document.resultRef,
          body: "Scheduled provider content.",
          rationale: "Apply the scheduled provider edit.",
        },
        documentProposalMutationCommand(session, "update_document", 1),
      );

      const identity = {
        taskId: scaffold.taskId,
        projectId: scaffold.projectId,
        coordinatorAgentId: scaffold.coordinator.id,
        executionGeneration: 0,
      };
      const request = {
        commandId: "scheduled-provider-submit",
        summary: "Scheduled provider update",
        include: [proposed.result_ref],
      };
      const submitted = await submitResult(db, identity, request);
      expect(submitted).toMatchObject({ resultState: "open", attemptState: "submitted" });
      // The replay path re-runs auto-accept against the armed apply.
      await expect(submitResult(db, identity, request)).resolves.toMatchObject({
        attemptId: submitted.attemptId,
      });
      const armed = await db
        .select({ id: taskEffects.id, state: taskEffects.state })
        .from(taskEffects)
        .where(eq(taskEffects.effectKind, "result_document_apply"));
      expect(armed.map((effect) => effect.state)).toEqual(["pending"]);

      // Quiescence reconcile auto-accepts under another ingress while the apply is pending.
      await expect(
        maybeAutoAcceptResultAttempt(db, {
          taskId: scaffold.taskId,
          attemptId: submitted.attemptId,
          ingress: "runtime_signal",
        }),
      ).resolves.toBeUndefined();
      expect(
        await db
          .select({ ingress: resultReviews.ingress, state: resultReviews.state })
          .from(resultReviews),
      ).toEqual([{ ingress: "mcp_agent", state: "pending" }]);
      expect((await db.select().from(resultReviews))[0]?.documentPublication).toBeNull();
      expect(await db.select().from(canvasSyncRequests)).toEqual([]);
    });
  });
});

describe("result-accept-library-publish", () => {
  type TestDb = Awaited<ReturnType<typeof createTestDatabase>>["db"];

  async function includeProposal(
    db: TestDb,
    input: { projectId: string; attemptId: string; ref: string; position: number },
  ) {
    const parsed = parseDocumentTaskRefSource(input.ref);
    if (parsed?.kind !== "documentProposal") throw new Error("proposal ref missing");
    const [source] = await db
      .select({ document: documents, proposal: documentProposals })
      .from(documents)
      .innerJoin(
        documentProposals,
        and(
          eq(documentProposals.documentId, documents.id),
          eq(documentProposals.number, parsed.proposal),
        ),
      )
      .where(
        and(eq(documents.seq, parsed.documentSequence), eq(documents.projectId, input.projectId)),
      );
    if (!source) throw new Error("proposal source missing");
    await db.insert(resultItems).values({
      id: ulid(),
      projectId: input.projectId,
      attemptId: input.attemptId,
      position: input.position,
      registeredType: "document_proposal",
      role: "primary",
      title: source.proposal.title,
      displayMetadata: { document: input.ref },
      documentId: source.document.id,
      documentProposalId: source.proposal.id,
    });
    return source.document.id;
  }

  async function makeSlackTask(db: TestDb, scaffold: ScaffoldResult, channel: string) {
    const slack = await seedSlackIntegration(db, scaffold);

    await seedSlackTaskChannel(db, scaffold, { channel, ts: "1700000000.000001" });

    return slack;
  }

  async function publicationFor(
    db: TestDb,
    scaffold: ScaffoldResult,
    submitted: { resultId: string; attemptId: string },
    requestNonce: string,
  ) {
    const choices = await prepareResultDocumentPublicationChoices(db, "slack", {
      taskId: scaffold.taskId,
      ...submitted,
      authenticatedSurface: { kind: "web", actorUserId: scaffold.userId },
      requestNonce,
    });
    expect(choices).toHaveLength(1);
    if (!choices[0]) throw new Error("missing publication choice");
    return choices[0].documentPublication;
  }

  async function createSiblingTask(db: TestDb, scaffold: ScaffoldResult, number: number) {
    const taskId = ulid();
    await createTaskWithLifecycle(db, {
      task: withTaskExecutionPolicy({
        id: taskId,
        projectId: scaffold.projectId,
        workflowId: scaffold.workflowId,
        number,
        slug: `sibling-${String(number)}`,
        title: "Sibling task",
        content: "Owns a document the Slack task edits through an attachment.",
        requirePlanApproval: false,
        createdBy: scaffold.userId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: `test:sibling-${String(number)}:create`,
      ingress: "browser",
      receipt: { scope: "project", scopeId: scaffold.projectId },
    });
    return taskId;
  }

  /**
   * Four proposal documents on one attempt:
   * - `created`: a create proposal of this task;
   * - `taskPlaced`: a task document of this task;
   * - `library`: a Library document attached with edit access;
   * - `otherTask`: a document placed on a sibling task, attached with edit access.
   */
  async function seedFourProposals(db: TestDb, scaffold: ScaffoldResult, siblingNumber: number) {
    const human = { projectId: scaffold.projectId, userId: scaffold.userId };
    const session = buildMcpSession(scaffold, "coordinator");
    let invocation = 0;
    const command = (tool: "create_document" | "update_document") =>
      documentProposalMutationCommand(session, tool, ++invocation);

    const created = await createDocumentProposal(
      db,
      session,
      {
        title: "Created runbook",
        kind: "general",
        body: "# Runbook\n\nNew content.",
        rationale: "Create the runbook.",
      },
      command("create_document"),
    );

    const taskDoc = await createDocumentAsHuman(db, human, {
      placement: "task",
      taskId: scaffold.taskId,
      title: "Task notes",
      kind: "general",
      body: "Task notes v1.",
      rationale: "Seed a task-placed document.",
    });
    const taskDocProposal = await updateDocumentProposal(
      db,
      session,
      { ref: taskDoc.resultRef, body: "Task notes v2.", rationale: "Update task notes." },
      command("update_document"),
    );

    const libraryDoc = await createDocumentAsHuman(db, human, {
      placement: "library",
      title: "Library playbook",
      kind: "general",
      body: "Playbook v1.",
      rationale: "Seed a Library document.",
    });
    await grantDocumentAttachmentAsHuman(db, human, {
      documentId: libraryDoc.id,
      taskId: scaffold.taskId,
      revisionId: libraryDoc.revision.id,
      role: "dependency",
      agentAccess: "edit",
    });
    const libraryProposal = await updateDocumentProposal(
      db,
      session,
      { ref: libraryDoc.resultRef, body: "Playbook v2.", rationale: "Update the playbook." },
      command("update_document"),
    );

    const siblingTaskId = await createSiblingTask(db, scaffold, siblingNumber);
    const siblingDoc = await createDocumentAsHuman(db, human, {
      placement: "task",
      taskId: siblingTaskId,
      title: "Sibling spec",
      kind: "general",
      body: "Sibling spec v1.",
      rationale: "Seed another task's document.",
    });
    await grantDocumentAttachmentAsHuman(db, human, {
      documentId: siblingDoc.id,
      taskId: scaffold.taskId,
      revisionId: siblingDoc.revision.id,
      role: "dependency",
      agentAccess: "edit",
    });
    const siblingProposal = await updateDocumentProposal(
      db,
      session,
      { ref: siblingDoc.resultRef, body: "Sibling spec v2.", rationale: "Update the spec." },
      command("update_document"),
    );

    const submitted = await seedSubmittedResult(db, scaffold.taskId, "Accept four documents");
    const refs = [
      created.result_ref,
      taskDocProposal.result_ref,
      libraryProposal.result_ref,
      siblingProposal.result_ref,
    ];
    const ids: string[] = [];
    for (const [position, ref] of refs.entries()) {
      ids.push(
        await includeProposal(db, {
          projectId: scaffold.projectId,
          attemptId: submitted.attemptId,
          ref,
          position,
        }),
      );
    }
    const [createdId, taskPlacedId, libraryId, otherTaskId] = ids as [
      string,
      string,
      string,
      string,
    ];
    return {
      submitted,
      siblingTaskId,
      documents: {
        created: createdId,
        taskPlaced: taskPlacedId,
        library: libraryId,
        otherTask: otherTaskId,
      },
    };
  }

  async function placementOf(db: TestDb, documentId: string) {
    const [row] = await db
      .select({
        placement: documents.placement,
        taskId: documents.taskId,
        sourceTaskId: documents.sourceTaskId,
        version: documents.version,
        body: documents.body,
      })
      .from(documents)
      .where(eq(documents.id, documentId));
    return row;
  }

  async function changelogOf(db: TestDb, documentId: string) {
    return db
      .select({
        version: documentChangelog.documentVersion,
        action: documentChangelog.action,
        diff: documentChangelog.diff,
        taskId: documentChangelog.taskId,
      })
      .from(documentChangelog)
      .where(eq(documentChangelog.documentId, documentId))
      .orderBy(asc(documentChangelog.documentVersion));
  }

  async function requestsFor(db: TestDb, documentIds: readonly string[]) {
    const rows = await db.select().from(canvasSyncRequests).orderBy(asc(canvasSyncRequests.id));
    return rows
      .filter((row) => documentIds.includes(row.documentId))
      .map((row) => ({
        documentId: row.documentId,
        projectId: row.projectId,
        hostTaskId: row.hostTaskId,
        reason: row.reason,
      }));
  }

  describe("Slack task acceptance: Library placement and publish intent", () => {
    let cleanup: (() => Promise<void>) | undefined;

    beforeEach(() => {
      setSlackRoutingClientFactory(() => createFakeSlackClient());
    });
    afterEach(async () => {
      setSlackRoutingClientFactory();
      await cleanup?.();
      cleanup = undefined;
    });

    it("moves task-placed proposals to the Library and leaves Library and other-task documents in place", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 9440,
        taskSlug: "slack-accept-library-move",
        withWorker: false,
      });
      await makeSlackTask(db, scaffold, "CLIBMOVE");
      const fixture = await seedFourProposals(db, scaffold, 9441);
      const allIds = Object.values(fixture.documents);

      await expect(
        acceptResultAttempt(db, {
          taskId: scaffold.taskId,
          resultId: fixture.submitted.resultId,
          attemptId: fixture.submitted.attemptId,
          actor: { kind: "user", id: scaffold.userId },
          decision: "accept",
          commandId: "slack-accept-library-move",
        }),
      ).resolves.toMatchObject({ decision: "accept", replayed: false });

      expect(await placementOf(db, fixture.documents.created)).toEqual({
        placement: "library",
        taskId: null,
        sourceTaskId: scaffold.taskId,
        version: 1,
        body: "# Runbook\n\nNew content.",
      });
      expect(await placementOf(db, fixture.documents.taskPlaced)).toEqual({
        placement: "library",
        taskId: null,
        sourceTaskId: scaffold.taskId,
        version: 2,
        body: "Task notes v2.",
      });
      expect(await placementOf(db, fixture.documents.library)).toMatchObject({
        placement: "library",
        taskId: null,
        version: 2,
        body: "Playbook v2.",
      });
      expect(await placementOf(db, fixture.documents.otherTask)).toMatchObject({
        placement: "task",
        taskId: fixture.siblingTaskId,
        version: 2,
        body: "Sibling spec v2.",
      });

      // The move folds into the accepted version: one changelog row per applied
      // proposal, and only the task-placed update records the placement change.
      const taskPlacedLog = await changelogOf(db, fixture.documents.taskPlaced);
      expect(taskPlacedLog.map((row) => row.version)).toEqual([1, 2]);
      expect(taskPlacedLog[1]).toMatchObject({ action: "update", taskId: scaffold.taskId });
      expect(taskPlacedLog[1]?.diff).toMatchObject({ placement: { old: "task", new: "library" } });
      const createdLog = await changelogOf(db, fixture.documents.created);
      expect(createdLog).toEqual([expect.objectContaining({ version: 1, action: "create" })]);
      for (const unmoved of [fixture.documents.library, fixture.documents.otherTask]) {
        const log = await changelogOf(db, unmoved);
        expect(log.map((row) => row.version)).toEqual([1, 2]);
        expect(log[1]?.diff).not.toHaveProperty("placement");
      }
      expect(
        await db
          .select({ rationale: documentChangelog.rationale })
          .from(documentChangelog)
          .where(eq(documentChangelog.rationale, RESULT_DOCUMENT_LIBRARY_MOVE_RATIONALE)),
      ).toEqual([]);

      // A plain accept records no publish intent.
      expect(await requestsFor(db, allIds)).toEqual([]);
      const [review] = await db
        .select({
          documentPublication: resultReviews.documentPublication,
          state: resultReviews.state,
        })
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, fixture.submitted.attemptId));
      expect(review).toEqual({ documentPublication: null, state: "committed" });
    });

    it("keeps a non-Slack task's accept unchanged and refuses to publish from it", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 9442,
        taskSlug: "non-slack-accept",
        withWorker: false,
      });
      const eligible = await scaffoldTask(db, {
        taskNumber: 9490,
        taskSlug: "eligible-publication-source",
        withWorker: false,
      });
      await makeSlackTask(db, eligible, "CELIGIBLE");
      const source = await seedFourProposals(db, eligible, 9491);
      const documentPublication = await publicationFor(
        db,
        eligible,
        source.submitted,
        "foreign-publication-choice",
      );
      // The project has a Slack integration; the task does not use it.
      await seedSlackIntegration(db, scaffold);
      const fixture = await seedFourProposals(db, scaffold, 9443);
      const input = {
        taskId: scaffold.taskId,
        resultId: fixture.submitted.resultId,
        attemptId: fixture.submitted.attemptId,
        actor: { kind: "user" as const, id: scaffold.userId },
        decision: "accept" as const,
      };

      await expect(
        acceptResultAttempt(db, {
          ...input,
          commandId: "non-slack-publish",
          documentPublication,
        }),
      ).rejects.toThrow("Couldn't publish. Try again.");
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, fixture.submitted.attemptId)),
      ).toEqual([]);
      expect(await placementOf(db, fixture.documents.taskPlaced)).toMatchObject({
        placement: "task",
        taskId: scaffold.taskId,
        version: 1,
      });

      await expect(
        acceptResultAttempt(db, { ...input, commandId: "non-slack-plain" }),
      ).resolves.toMatchObject({ decision: "accept", replayed: false });
      expect(await placementOf(db, fixture.documents.created)).toMatchObject({
        placement: "task",
        taskId: scaffold.taskId,
        version: 1,
      });
      expect(await placementOf(db, fixture.documents.taskPlaced)).toMatchObject({
        placement: "task",
        taskId: scaffold.taskId,
        version: 2,
      });
      expect(await placementOf(db, fixture.documents.otherTask)).toMatchObject({
        placement: "task",
        taskId: fixture.siblingTaskId,
      });
      for (const id of Object.values(fixture.documents)) {
        const log = await changelogOf(db, id);
        expect(log.at(-1)?.diff).not.toHaveProperty("placement");
      }
      expect(await requestsFor(db, Object.values(fixture.documents))).toEqual([]);
    });

    it("arms one publish request per applied document and the drain binds a general document", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 9444,
        taskSlug: "slack-accept-publish",
        withWorker: false,
      });
      const slack = await makeSlackTask(db, scaffold, "CPUBLISH");
      const fixture = await seedFourProposals(db, scaffold, 9445);
      const allIds = Object.values(fixture.documents);
      const documentPublication = await publicationFor(
        db,
        scaffold,
        fixture.submitted,
        "accept-choice",
      );

      await expect(
        acceptResultAttempt(db, {
          taskId: scaffold.taskId,
          resultId: fixture.submitted.resultId,
          attemptId: fixture.submitted.attemptId,
          actor: { kind: "user", id: scaffold.userId },
          decision: "accept",
          commandId: "slack-accept-publish",
          documentPublication,
        }),
      ).resolves.toMatchObject({ decision: "accept", replayed: false });

      const [review] = await db
        .select({
          documentPublication: resultReviews.documentPublication,
          state: resultReviews.state,
        })
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, fixture.submitted.attemptId));
      expect(review).toEqual({ documentPublication, state: "committed" });
      const [attempt] = await db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, fixture.submitted.attemptId));
      expect(attempt?.state).toBe("accepted");

      const publishRequests = (await requestsFor(db, allIds)).filter(
        (row) => row.reason === "publish",
      );
      expect(publishRequests).toHaveLength(4);
      expect(new Set(publishRequests.map((row) => row.documentId))).toEqual(new Set(allIds));
      for (const request of publishRequests) {
        expect(request).toMatchObject({
          projectId: scaffold.projectId,
          hostTaskId: scaffold.taskId,
        });
      }

      await runCanvasSyncDrainLane(db);
      const bindings = await db
        .select({
          documentId: documentBindings.documentId,
          origin: documentBindings.origin,
          state: documentBindings.state,
          projectIntegrationId: documentBindings.projectIntegrationId,
        })
        .from(documentBindings);
      // Every kind is general. The publish reason skips the Canvas kind gate,
      // and the host rule admits each document: source task, attachment, or
      // attachment to another task's document.
      expect(bindings).toHaveLength(4);
      for (const id of allIds) {
        expect(bindings).toContainEqual({
          documentId: id,
          origin: "owned",
          state: "provisioning",
          projectIntegrationId: slack.binding.id,
        });
      }
      expect(await requestsFor(db, allIds)).toEqual([]);
    });

    it("refuses to publish an attempt without document proposals", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 9446,
        taskSlug: "slack-publish-no-proposals",
        withWorker: false,
      });
      await makeSlackTask(db, scaffold, "CNOPROPOSAL");
      const eligible = await scaffoldTask(db, {
        taskNumber: 9490,
        taskSlug: "eligible-publication-source",
        withWorker: false,
      });
      await makeSlackTask(db, eligible, "CELIGIBLE");
      const source = await seedFourProposals(db, eligible, 9491);
      const documentPublication = await publicationFor(
        db,
        eligible,
        source.submitted,
        "foreign-publication-choice",
      );
      const submitted = await seedSubmittedResult(db, scaffold.taskId, "Nothing to publish");
      const input = {
        taskId: scaffold.taskId,
        resultId: submitted.resultId,
        attemptId: submitted.attemptId,
        actor: { kind: "user" as const, id: scaffold.userId },
        decision: "accept" as const,
      };

      await expect(
        acceptResultAttempt(db, {
          ...input,
          commandId: "no-proposal-publish",
          documentPublication,
        }),
      ).rejects.toThrow("Couldn't publish. Try again.");
      expect(
        await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, submitted.attemptId)),
      ).toEqual([]);
      expect(await db.select().from(canvasSyncRequests)).toEqual([]);
    });

    it.each([
      ["request_changes", { kind: "user" }],
      ["accept", { kind: "agent" }],
    ] as const)(
      "refuses document publication on %s by a %o actor before any write",
      async (decision, actorShape) => {
        const { db, pglite } = await createTestDatabase();
        cleanup = () => destroyTestDatabase(pglite);
        const scaffold = await scaffoldTask(db, {
          taskNumber: 9447,
          taskSlug: "slack-publish-wrong-command",
          withWorker: false,
        });
        await makeSlackTask(db, scaffold, "CWRONGCMD");
        const fixture = await seedFourProposals(db, scaffold, 9448);
        const documentPublication = await publicationFor(
          db,
          scaffold,
          fixture.submitted,
          "wrong-actor-choice",
        );
        const actor =
          actorShape.kind === "user"
            ? { kind: "user" as const, id: scaffold.userId }
            : { kind: "agent" as const, id: scaffold.coordinator.id };
        await expect(
          acceptResultAttempt(db, {
            taskId: scaffold.taskId,
            resultId: fixture.submitted.resultId,
            attemptId: fixture.submitted.attemptId,
            actor,
            decision,
            commandId: `wrong-command-${decision}`,
            documentPublication,
            ...(decision === "request_changes" ? { reviewComment: "Needs work." } : {}),
          } as Parameters<typeof acceptResultAttempt>[1]),
        ).rejects.toThrow(
          decision === "request_changes"
            ? "Expected an accept decision"
            : "only a member's accept can publish documents",
        );
        expect(
          await db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.attemptId, fixture.submitted.attemptId)),
        ).toEqual([]);
        expect(await requestsFor(db, Object.values(fixture.documents))).toEqual([]);
      },
    );

    it("refuses a replay with a different publication reference and replays the exact reference", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 9449,
        taskSlug: "slack-publish-replay",
        withWorker: false,
      });
      await makeSlackTask(db, scaffold, "CREPLAY");
      const fixture = await seedFourProposals(db, scaffold, 9450);
      const allIds = Object.values(fixture.documents);
      const documentPublication = await publicationFor(
        db,
        scaffold,
        fixture.submitted,
        "replay-choice",
      );
      const otherPublication = await publicationFor(
        db,
        scaffold,
        fixture.submitted,
        "different-replay-choice",
      );
      const input = {
        taskId: scaffold.taskId,
        resultId: fixture.submitted.resultId,
        attemptId: fixture.submitted.attemptId,
        actor: { kind: "user" as const, id: scaffold.userId },
        decision: "accept" as const,
        commandId: "slack-publish-replay",
      };

      await expect(
        acceptResultAttempt(db, { ...input, documentPublication }),
      ).resolves.toMatchObject({ replayed: false });
      const [committed] = await db
        .select({ id: resultReviews.id, requestHash: resultReviews.requestHash })
        .from(resultReviews)
        .where(eq(resultReviews.attemptId, fixture.submitted.attemptId));
      expect(
        (
          await db
            .select()
            .from(slackCanvasPublishRequests)
            .where(eq(slackCanvasPublishRequests.id, documentPublication.requestId))
        )[0],
      ).toMatchObject({ consumedCommandId: input.commandId, consumedActorUserId: scaffold.userId });
      await db
        .update(slackCanvasPublishRequests)
        .set({ expiresAt: sql`CURRENT_TIMESTAMP - interval '1 minute'` })
        .where(eq(slackCanvasPublishRequests.id, documentPublication.requestId));
      const revisionCount = (await db.select().from(documentRevisions)).length;
      const requestCount = (await requestsFor(db, allIds)).length;

      await expect(acceptResultAttempt(db, input)).rejects.toThrow();
      await expect(
        acceptResultAttempt(db, { ...input, documentPublication: otherPublication }),
      ).rejects.toThrow();
      await expect(
        acceptResultAttempt(db, { ...input, documentPublication }),
      ).resolves.toMatchObject({ replayed: true });

      expect(
        await db
          .select({ id: resultReviews.id, requestHash: resultReviews.requestHash })
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, fixture.submitted.attemptId)),
      ).toEqual([committed]);
      expect(await db.select().from(documentRevisions)).toHaveLength(revisionCount);
      expect(await requestsFor(db, allIds)).toHaveLength(requestCount);
    });

    it("refuses a publish replay of a plain accept under the same command id", async () => {
      const { db, pglite } = await createTestDatabase();
      cleanup = () => destroyTestDatabase(pglite);
      const scaffold = await scaffoldTask(db, {
        taskNumber: 9451,
        taskSlug: "slack-plain-replay",
        withWorker: false,
      });
      await makeSlackTask(db, scaffold, "CPLAINREPLAY");
      const fixture = await seedFourProposals(db, scaffold, 9452);
      const documentPublication = await publicationFor(
        db,
        scaffold,
        fixture.submitted,
        "plain-choice",
      );
      const input = {
        taskId: scaffold.taskId,
        resultId: fixture.submitted.resultId,
        attemptId: fixture.submitted.attemptId,
        actor: { kind: "user" as const, id: scaffold.userId },
        decision: "accept" as const,
        commandId: "slack-plain-replay",
      };

      await expect(acceptResultAttempt(db, input)).resolves.toMatchObject({ replayed: false });
      await expect(acceptResultAttempt(db, { ...input, documentPublication })).rejects.toThrow();
      await expect(acceptResultAttempt(db, input)).resolves.toMatchObject({ replayed: true });
      expect(await requestsFor(db, Object.values(fixture.documents))).toEqual([]);
    });
  });
});
