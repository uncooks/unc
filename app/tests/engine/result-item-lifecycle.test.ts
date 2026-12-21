import { fixtureCodePin } from "../helpers/fixtures";
import { insertChildAdmission } from "@/server/engine/child-admissions";
import { tasks, projectLinks } from "@/server/db/schema";
import { formatResultRef, formatTaskRef } from "@/lib/unc-ref";
import { collectResultItems } from "@/server/engine/results/items";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { and, eq, asc, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  events,
  resultAttempts,
  resultReviews,
  documentBindings,
  documentObservations,
  documentRevisions,
  documents,
  integrationEntities,
  projects,
  resultItems,
  artifacts,
  integrationActionReceipts,
  taskEffects,
  taskResults,
  taskStates,
  taskAttachments,
} from "@/server/db/schema";
import { submitResult } from "@/server/engine/results/service";
import {
  requestResultChangesAs,
  acceptResultAttempt,
  acceptResultAttemptInTransaction,
} from "@/server/engine/results/review";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  scaffoldTask,
  type ScaffoldResult,
  buildMcpSession,
  scaffoldTaskDocumentSource,
} from "../helpers/fixtures";
import { createHash } from "node:crypto";
import { ulid } from "ulid";
import { type JsonValue } from "@/lib/json-value";
import {
  formatDocumentRef,
  formatDocumentRevisionRef,
  formatObservationRef,
  formatResultItemRef,
} from "@/lib/unc-ref";
import { type ResolvedMcpSession } from "@/server/mcp/session";
import { okJson, type RunTool, type ToolRegistrar } from "@/server/mcp/register-tools";
import { registerReadTool } from "@/server/mcp/tools/read";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { loadResultAttemptView } from "@/server/engine/results/view";
import { seedSlackIntegration } from "../helpers/slack";
import {
  insertDocumentFixtures,
  insertTaskDocumentAttachmentFixture,
} from "../helpers/document-fixtures";
import { allocateTaskOwnedProjectSerial } from "@/server/engine/serials";
import { buildFrozenResultValidationContent } from "@/server/engine/results/validation-content";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { loadTaskResultViews } from "@/server/engine/results/task-view";

describe("result-submission-card", () => {
  type EventRow = typeof events.$inferSelect;

  async function cardRows(db: TestDb, taskId: string): Promise<EventRow[]> {
    return db
      .select()
      .from(events)
      .where(and(eq(events.taskId, taskId), eq(events.eventType, "ResultAttemptSubmitted")));
  }

  function cardPayload(row: EventRow): {
    type: "ResultAttemptSubmitted";
    resultId: string;
    attemptId: string;
    summary: string;
  } {
    const payload = row.payload;
    if (payload.type !== "ResultAttemptSubmitted") {
      throw new Error("card event row carries the wrong payload type");
    }
    return payload;
  }

  async function submitItemless(
    db: TestDb,
    fixture: ScaffoldResult,
    commandId: string,
    summary: string,
  ) {
    return submitResult(
      db,
      {
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        coordinatorAgentId: fixture.coordinator.id,
        executionGeneration: 0,
      },
      { commandId, summary, include: [] },
    );
  }

  describe("Result submission card event", () => {
    it("writes one wire-legal, mappable card event per committed attempt", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const fixture = await scaffoldTask(db, {
          taskStatus: "running",
          coordinatorState: "idle",
          workerState: "idle",
        });
        await updateTaskPolicy(db, fixture.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
        });

        const first = await submitItemless(db, fixture, "card:1", "First answer.");
        const rows = await cardRows(db, fixture.taskId);
        expect(rows).toHaveLength(1);
        const [row] = rows;
        if (!row) throw new Error("card event row missing");
        expect(row.agentId).toBe(fixture.coordinator.id);
        expect(row.source).toBe("agent");
        expect(cardPayload(row)).toMatchObject({
          type: "ResultAttemptSubmitted",
          resultId: first.resultId,
          attemptId: first.attemptId,
          summary: "First answer.",
        });

        // The row must survive the wire projection and map to the card row.
        const transcript = mapUiEventWireToTranscriptEvent(uiEventWireFromRow(row));
        expect(transcript).toMatchObject({
          kind: "result",
          resultId: first.resultId,
          attemptId: first.attemptId,
          summary: "First answer.",
          agentId: fixture.coordinator.id,
        });

        // A replayed command is not a second submission and not a second card.
        await submitItemless(db, fixture, "card:1", "First answer.");
        expect(await cardRows(db, fixture.taskId)).toHaveLength(1);

        // A resubmission is a new attempt with exactly one card of its own.
        await requestResultChangesAs(db, {
          taskId: fixture.taskId,
          resultId: first.resultId,
          attemptId: first.attemptId,
          actor: { kind: "user", id: fixture.userId },
          feedback: "Tighten the answer and resubmit.",
          commandId: "card:changes-1",
        });
        const second = await submitItemless(db, fixture, "card:2", "Repaired answer.");
        expect(second.attemptId).not.toBe(first.attemptId);
        const [review] = await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, first.attemptId));
        expect(review).toMatchObject({
          decision: "changes_requested",
          state: "committed",
          owningGoalTaskId: null,
        });
        const [secondAttempt] = await db
          .select({ answeredReviewId: resultAttempts.answeredReviewId })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, second.attemptId));
        expect(secondAttempt?.answeredReviewId).toBe(review?.id);
        const resubmitted = await cardRows(db, fixture.taskId);
        expect(resubmitted).toHaveLength(2);
        const secondCard = resubmitted
          .map((candidate) => cardPayload(candidate))
          .find((payload) => payload.attemptId === second.attemptId);
        expect(secondCard).toMatchObject({ summary: "Repaired answer." });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("result-item-refs-rename", () => {
  const RENAMED_SLUG = "renamed-observation-project";

  async function readJson(
    db: TestDb,
    session: ResolvedMcpSession,
    ref: string,
  ): Promise<Record<string, JsonValue>> {
    let callback:
      | ((input: { ref: string }) => Promise<{ content: { type: string; text: string }[] }>)
      | undefined;
    const registrar: ToolRegistrar = {
      registerTool(name, _config, handler) {
        if (name === "read") callback = handler as never;
      },
    };
    const runTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);
    registerReadTool(registrar, db, session, runTool);
    if (!callback) throw new Error("read handler missing");
    const response = await callback({ ref });
    const text = response.content[0]?.text;
    if (text === undefined) throw new Error(`read returned no content for ${ref}`);
    return JSON.parse(text) as Record<string, JsonValue>;
  }

  describe("Result item refs after a project slug change", () => {
    it("rebuilds a provider observation item's ref with the current slug for agents", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 2141,
          taskSlug: "result-observation-rename",
          coordinatorState: "working",
        });
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
        });
        const documentId = ulid();
        const revisionId = ulid();
        await insertDocumentFixtures(db, {
          id: documentId,
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          ...scaffoldTaskDocumentSource(seeded),
          seq: 1,
          title: "Provider document",
          body: "Provider revision",
        });
        await db.insert(documentRevisions).values({
          id: revisionId,
          projectId: seeded.projectId,
          documentId,
          version: 1,
          canonicalMarkdown: "Provider revision",
          contentHash: `sha256:${createHash("sha256").update("Provider document\nProvider revision").digest("hex")}`,
          title: "Provider document",
          rationale: "Provider fixture revision",
          sourceKind: "provider",
        });
        await db
          .update(documents)
          .set({ currentRevisionId: revisionId, version: 1, body: "Provider revision" })
          .where(eq(documents.id, documentId));
        await insertTaskDocumentAttachmentFixture(db, {
          id: ulid(),
          projectId: seeded.projectId,
          documentId,
          taskId: seeded.taskId,
          role: "reference",
          consumedRevisionId: revisionId,
          grantedByUserId: seeded.userId,
        });
        const integration = await seedSlackIntegration(db, seeded);
        const entityId = ulid();
        await db.insert(integrationEntities).values({
          id: entityId,
          accountId: seeded.accountId,
          providerScopeId: integration.providerScopeId,
          accountIntegrationId: integration.integration.id,
          entityKind: "document",
          externalId: "observation-rename-document",
        });
        const bindingId = ulid();
        await db.insert(documentBindings).values({
          id: bindingId,
          accountId: seeded.accountId,
          projectId: seeded.projectId,
          documentId,
          accountIntegrationId: integration.integration.id,
          providerScopeId: integration.providerScopeId,
          integrationEntityId: entityId,
          projectIntegrationId: integration.binding.id,
          creationProvenance: "fixture",
          createdByUserId: seeded.userId,
        });
        const observationId = ulid();
        await db.insert(documentObservations).values({
          id: observationId,
          projectId: seeded.projectId,
          number: 17,
          bindingId,
          documentId,
          documentRevisionId: revisionId,
          providerRevisionToken: "provider-r1",
          cause: "fixture",
          observedAt: new Date("2026-09-01T00:00:00Z"),
          verifiedCurrentAt: new Date("2026-09-01T00:00:01Z"),
          availability: "available",
        });
        await db
          .update(documentBindings)
          .set({ currentObservationId: observationId })
          .where(eq(documentBindings.id, bindingId));

        const submittedObservationRef = formatObservationRef(seeded.projectSlug, "slack", 17);
        const submitted = await commitResultSubmission(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          coordinatorAgentId: seeded.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          repository: null,
          request: {
            commandId: "observation-before-rename",
            summary: "Provider observation",
            include: [submittedObservationRef],
          },
        });
        const [stored] = await db
          .select({ displayMetadata: resultItems.displayMetadata })
          .from(resultItems)
          .where(eq(resultItems.attemptId, submitted.attemptId));
        expect(stored?.displayMetadata.observation).toBe(submittedObservationRef);

        await db
          .update(projects)
          .set({ slug: RENAMED_SLUG })
          .where(eq(projects.id, seeded.projectId));

        const renamedObservationRef = formatObservationRef(RENAMED_SLUG, "slack", 17);
        const view = await loadResultAttemptView(db, {
          taskId: seeded.taskId,
          attemptId: submitted.attemptId,
          validationRequired: false,
        });
        expect(view.items).toHaveLength(1);
        expect(view.items[0]?.displayMetadata).toEqual({
          ...stored?.displayMetadata,
          observation: renamedObservationRef,
        });

        const session = buildMcpSession({ ...seeded, projectSlug: RENAMED_SLUG }, "coordinator");
        const item = await readJson(db, session, formatResultItemRef(RENAMED_SLUG, 1, 1, 1));
        expect(item.display_metadata).toMatchObject({ observation: renamedObservationRef });
        expect(await readJson(db, session, renamedObservationRef)).toMatchObject({
          document_ref: formatDocumentRef(RENAMED_SLUG, 1),
          revision_ref: formatDocumentRevisionRef(RENAMED_SLUG, 1, 1),
        });
        // The stored JSON keeps the submission-time ref.
        const [unchanged] = await db
          .select({ displayMetadata: resultItems.displayMetadata })
          .from(resultItems)
          .where(eq(resultItems.attemptId, submitted.attemptId));
        expect(unchanged?.displayMetadata.observation).toBe(submittedObservationRef);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("result-items-cancel-e2e", () => {
  describe("Result automatic items and terminal cancellation", () => {
    it("freezes automatic evidence once and cancels the open Result on canonical task cancellation", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 2180,
          taskSlug: "result-automatic-items",
          coordinatorState: "working",
        });
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
        });

        const childTaskId = ulid();
        await createTaskWithLifecycle(db, {
          task: withTaskExecutionPolicy({
            ...(await fixtureCodePin(db, seeded.projectId)),
            id: childTaskId,
            projectId: seeded.projectId,
            number: 2181,
            workflowId: seeded.workflowId,
            slug: "result-automatic-child",
            title: "Direct child",
            content: "Child",
            relatedTaskId: seeded.taskId,
            goalTaskId: seeded.taskId,
            parentTaskId: seeded.taskId,
            createdBy: seeded.userId,

            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: "seed-result-automatic-child",
          ingress: "browser",

          receipt: { scope: "project", scopeId: seeded.projectId },
        });
        const acceptedChildResultId = ulid();
        const resultSerial = await allocateTaskOwnedProjectSerial(db, childTaskId, "result");
        await db.insert(taskResults).values({
          id: acceptedChildResultId,
          projectId: seeded.projectId,
          taskId: childTaskId,
          cycle: 1,
          number: resultSerial.number,
          state: "accepted",
          acceptanceCause: "historical_success",
          acceptedAt: new Date("2026-08-30T00:00:00Z"),
        });

        const artifactId = ulid();
        await db.insert(artifacts).values({
          seq: 2,
          id: artifactId,
          taskId: seeded.taskId,
          type: "commit",
          title: "Frozen commit evidence",
          refData: { sha: "a".repeat(40) },
          createdAt: new Date("2026-08-30T00:00:02Z"),
        });
        const branchArtifactId = ulid();
        await db.insert(artifacts).values({
          seq: 3,
          id: branchArtifactId,
          taskId: seeded.taskId,
          type: "branch-pushed",
          title: "Pushed branch",
          refData: { branch: "result-branch", headSha: "d".repeat(40) },
          createdAt: new Date("2026-08-30T00:00:03Z"),
        });
        const integration = await seedSlackIntegration(db, seeded);
        const receiptId = ulid();
        await db.insert(integrationActionReceipts).values({
          id: receiptId,
          accountId: seeded.accountId,
          projectId: seeded.projectId,
          accountIntegrationId: integration.integration.id,
          projectIntegrationId: integration.binding.id,
          idempotencyKey: "automatic-result-receipt",
          authorizingUserId: seeded.userId,
          actingTaskProjectId: seeded.projectId,
          taskId: seeded.taskId,
          providerOperation: "publish_document",
          target: "provider-target",
          targetKind: "external",
          preparedPayloadHash: "b".repeat(64),
          confirmedProviderIdentity: "provider-message-1",
          state: "confirmed",
          confirmedAt: new Date("2026-08-30T00:00:01Z"),
        });

        const documentId = ulid();
        const revisionId = ulid();
        await insertDocumentFixtures(db, {
          id: documentId,
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          ...scaffoldTaskDocumentSource(seeded),
          seq: 1,
          title: "Primary document",
          body: "Primary body",
        });
        await db.insert(documentRevisions).values({
          id: revisionId,
          projectId: seeded.projectId,
          documentId,
          version: 1,
          canonicalMarkdown: "Primary body",
          contentHash: `sha256:${createHash("sha256").update("Primary document\nPrimary body").digest("hex")}`,
          title: "Primary document",
          rationale: "Result fixture",
          sourceKind: "agent",
        });
        await db
          .update(documents)
          .set({ currentRevisionId: revisionId, version: 1 })
          .where(eq(documents.id, documentId));

        const result = await commitResultSubmission(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          coordinatorAgentId: seeded.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: "automatic-items-submit",
            summary: "Result with frozen evidence",
            include: [formatDocumentRevisionRef(seeded.projectSlug, 1, 1)],
          },
          repository: null,
        });
        expect(result.items.map((item) => [item.position, item.type, item.role])).toEqual([
          [0, "document_revision", "primary"],
          [1, "task", "supporting"],
          [2, "related_result", "supporting"],
          [3, "artifact", "supporting"],
          [4, "action_receipt", "receipt"],
        ]);
        const persistedItems = await db
          .select()
          .from(resultItems)
          .where(eq(resultItems.attemptId, result.attemptId))
          .orderBy(asc(resultItems.position));
        expect(persistedItems).toHaveLength(5);
        expect(persistedItems[1]?.directTaskId).toBe(childTaskId);
        expect(persistedItems[2]?.acceptedResultId).toBe(acceptedChildResultId);
        expect(persistedItems[3]?.artifactId).toBe(artifactId);
        // A pushed branch is not deliverable evidence, so it is never frozen.
        expect(persistedItems.map((item) => item.artifactId)).not.toContain(branchArtifactId);
        expect(persistedItems[4]?.actionReceiptId).toBe(receiptId);
        expect(persistedItems[3]?.displayMetadata).toMatchObject({
          artifactSnapshot: {
            id: artifactId,
            taskId: seeded.taskId,
            type: "commit",
            title: "Frozen commit evidence",
            refData: { sha: "a".repeat(40) },
          },
        });

        await db
          .update(artifacts)
          .set({ title: "Mutated artifact", refData: { sha: "f".repeat(40), branch: "moving" } })
          .where(eq(artifacts.id, artifactId));
        await db
          .update(artifacts)
          .set({
            title: "Mutated branch artifact",
            refData: { branch: "other-branch", headSha: "e".repeat(40) },
          })
          .where(eq(artifacts.id, branchArtifactId));
        const validationInput = await buildFrozenResultValidationContent(db, {
          taskId: seeded.taskId,
          attemptId: result.attemptId,
        });
        expect(validationInput).toContain("items:");
        expect(validationInput).not.toContain("Mutated artifact");
        expect(validationInput).not.toContain("Mutated branch artifact");
        expect(validationInput).not.toContain("other-branch");
        const [frozenArtifactItem] = await db
          .select({ displayMetadata: resultItems.displayMetadata })
          .from(resultItems)
          .where(eq(resultItems.id, persistedItems[3]?.id ?? "missing"));
        expect(frozenArtifactItem?.displayMetadata).toEqual(persistedItems[3]?.displayMetadata);

        const [state] = await db
          .select({ revision: taskStates.lifecycleVersion, cycle: taskStates.cycle })
          .from(taskStates)
          .where(eq(taskStates.taskId, seeded.taskId));
        if (!state) throw new Error("task state missing");
        await claimTaskCloseTransition(db, seeded.taskId, {
          status: "cancelled",
          cause: "user",
          commandId: "cancel-result-task",
          ingress: "browser",
          expectedRevision: state.revision,
          expectedCycle: state.cycle,
          eagerDevNotification: false,
        });
        const [cancelledResult] = await db
          .select({ state: taskResults.state })
          .from(taskResults)
          .where(eq(taskResults.id, result.resultId));
        const [cancelledAttempt] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, result.attemptId));
        const [closedState] = await db
          .select({ phase: taskStates.phase, outcome: taskStates.outcome })
          .from(taskStates)
          .where(eq(taskStates.taskId, seeded.taskId));
        expect(cancelledResult?.state).toBe("cancelled");
        expect(cancelledAttempt?.state).toBe("cancelled");
        expect(closedState).toEqual({ phase: "closed", outcome: "abandoned" });
        expect(
          await db
            .select()
            .from(events)
            .where(eq(events.dedupeKey, "task-lifecycle-command:cancel-result-task")),
        ).toHaveLength(1);
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, seeded.taskId)),
        ).not.toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("result-provider-authority", () => {
  function revisionContentHash(title: string, body: string): string {
    return `sha256:${createHash("sha256").update(`${title}\n${body}`).digest("hex")}`;
  }

  describe("Result provider observation authority", () => {
    it("refuses an observation beyond the consumed revision, then accepts it after attachment advancement", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 2140,
          taskSlug: "result-provider-authority",
          coordinatorState: "working",
        });
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
        });
        const documentId = ulid();
        const firstRevisionId = ulid();
        const secondRevisionId = ulid();
        await insertDocumentFixtures(db, {
          id: documentId,
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          ...scaffoldTaskDocumentSource(seeded),
          seq: 1,
          title: "Provider document",
          body: "First revision",
        });
        await db.insert(documentRevisions).values([
          {
            id: firstRevisionId,
            projectId: seeded.projectId,
            documentId,
            version: 1,
            canonicalMarkdown: "First revision",
            contentHash: revisionContentHash("Provider document", "First revision"),
            title: "Provider document",
            rationale: "First fixture revision",
            sourceKind: "agent",
          },
          {
            id: secondRevisionId,
            projectId: seeded.projectId,
            documentId,
            version: 2,
            canonicalMarkdown: "Second revision",
            contentHash: revisionContentHash("Provider document", "Second revision"),
            title: "Provider document",
            rationale: "Second fixture revision",
            sourceKind: "provider",
          },
        ]);
        await db
          .update(documents)
          .set({ currentRevisionId: secondRevisionId, version: 2, body: "Second revision" })
          .where(eq(documents.id, documentId));
        await insertTaskDocumentAttachmentFixture(db, {
          id: ulid(),
          projectId: seeded.projectId,
          documentId,
          taskId: seeded.taskId,
          role: "reference",
          consumedRevisionId: firstRevisionId,
          grantedByUserId: seeded.userId,
        });

        const integration = await seedSlackIntegration(db, seeded);
        const entityId = ulid();
        await db.insert(integrationEntities).values({
          id: entityId,
          accountId: seeded.accountId,
          providerScopeId: integration.providerScopeId,
          accountIntegrationId: integration.integration.id,
          entityKind: "document",
          externalId: "provider-authority-document",
        });
        const bindingId = ulid();
        await db.insert(documentBindings).values({
          id: bindingId,
          accountId: seeded.accountId,
          projectId: seeded.projectId,
          documentId,
          accountIntegrationId: integration.integration.id,
          providerScopeId: integration.providerScopeId,
          integrationEntityId: entityId,
          projectIntegrationId: integration.binding.id,
          creationProvenance: "fixture",
          createdByUserId: seeded.userId,
        });
        const observationId = ulid();
        await db.insert(documentObservations).values({
          id: observationId,
          projectId: seeded.projectId,
          number: 10001,
          bindingId,
          documentId,
          documentRevisionId: secondRevisionId,
          providerRevisionToken: "provider-r2",
          cause: "fixture",
          observedAt: new Date("2026-08-30T00:00:00Z"),
          verifiedCurrentAt: new Date("2026-08-30T00:00:01Z"),
          availability: "available",
        });
        await db
          .update(documentBindings)
          .set({ currentObservationId: observationId })
          .where(eq(documentBindings.id, bindingId));

        const base = {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          coordinatorAgentId: seeded.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          repository: null,
        } as const;
        const firstRevisionRef = formatDocumentRevisionRef(seeded.projectSlug, 1, 1);
        const secondRevisionRef = formatDocumentRevisionRef(seeded.projectSlug, 1, 2);
        const observationRef = formatObservationRef(seeded.projectSlug, "slack", 10001);
        await expect(
          commitResultSubmission(db, {
            ...base,
            request: {
              commandId: "stale-document-revision",
              summary: "Stale document revision",
              include: [firstRevisionRef],
            },
          }),
        ).rejects.toThrow(/stale Result document revision/);
        await db
          .update(documentObservations)
          .set({ verifiedCurrentAt: null })
          .where(eq(documentObservations.id, observationId));
        await expect(
          commitResultSubmission(db, {
            ...base,
            request: {
              commandId: "stale-provider-observation",
              summary: "Stale provider observation",
              include: [observationRef],
            },
          }),
        ).rejects.toThrow(/stale provider observation/);
        await db
          .update(documentObservations)
          .set({ verifiedCurrentAt: new Date("2026-08-30T00:00:01Z") })
          .where(eq(documentObservations.id, observationId));
        await db.execute(
          sql`ALTER TABLE document_revisions ALTER COLUMN canonical_markdown DROP NOT NULL`,
        );
        await db.execute(
          sql`UPDATE document_revisions SET canonical_markdown = NULL WHERE id = ${secondRevisionId}`,
        );
        await expect(
          commitResultSubmission(db, {
            ...base,
            request: {
              commandId: "uninspectable-document-revision",
              summary: "Uninspectable document revision",
              include: [secondRevisionRef],
            },
          }),
        ).rejects.toThrow(/document revision has no inspectable content/);
        await expect(
          commitResultSubmission(db, {
            ...base,
            request: {
              commandId: "uninspectable-provider-observation",
              summary: "Uninspectable provider observation",
              include: [observationRef],
            },
          }),
        ).rejects.toThrow(/provider observation has no inspectable content/);
        expect(
          await db.select().from(taskResults).where(eq(taskResults.taskId, seeded.taskId)),
        ).toHaveLength(0);
        await db.execute(
          sql`UPDATE document_revisions SET canonical_markdown = ${"Second revision"} WHERE id = ${secondRevisionId}`,
        );
        await expect(
          commitResultSubmission(db, {
            ...base,
            request: {
              commandId: "provider-before-read-advance",
              summary: "Provider revision two",
              include: [observationRef],
            },
          }),
        ).rejects.toThrow(/not authorized by this task attachment/);
        expect(
          await db.select().from(taskResults).where(eq(taskResults.taskId, seeded.taskId)),
        ).toHaveLength(0);

        await db
          .update(taskAttachments)
          .set({ consumedRevisionId: secondRevisionId })
          .where(eq(taskAttachments.taskId, seeded.taskId));
        const accepted = await commitResultSubmission(db, {
          ...base,
          request: {
            commandId: "provider-after-read-advance",
            summary: "Provider revision two",
            include: [observationRef],
          },
        });
        expect(accepted.items).toEqual([
          expect.objectContaining({ type: "provider_observation", role: "primary", position: 0 }),
        ]);
        const [item] = await db
          .select()
          .from(resultItems)
          .where(eq(resultItems.attemptId, accepted.attemptId));
        expect(item?.providerObservationId).toBe(observationId);

        const thirdRevisionId = ulid();
        const acceptedObservationId = ulid();
        await db.insert(documentRevisions).values({
          id: thirdRevisionId,
          projectId: seeded.projectId,
          documentId,
          version: 3,
          canonicalMarkdown: "Accepted provider revision",
          contentHash: revisionContentHash(
            "Provider document accepted",
            "Accepted provider revision",
          ),
          title: "Provider document accepted",
          rationale: "Provider advanced before member acceptance",
          sourceKind: "provider",
        });
        await db
          .update(documents)
          .set({
            currentRevisionId: thirdRevisionId,
            version: 3,
            body: "Accepted provider revision",
          })
          .where(eq(documents.id, documentId));
        await db.insert(documentObservations).values({
          id: acceptedObservationId,
          projectId: seeded.projectId,
          number: 10002,
          bindingId,
          documentId,
          documentRevisionId: thirdRevisionId,
          providerRevisionToken: "provider-r3",
          cause: "fixture",
          observedAt: new Date("2026-08-30T00:01:00Z"),
          verifiedCurrentAt: new Date("2026-08-30T00:01:01Z"),
          availability: "available",
        });
        await db
          .update(documentBindings)
          .set({ currentObservationId: acceptedObservationId })
          .where(eq(documentBindings.id, bindingId));
        const [state] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, seeded.taskId));
        if (!state) throw new Error("Result review state missing");
        const acceptance = {
          taskId: seeded.taskId,
          resultId: accepted.resultId,
          attemptId: accepted.attemptId,
          actor: { kind: "user", id: seeded.userId },
          decision: "accept",
          commandId: "accept-provider-later-revision",
          expectedRevision: state.lifecycleVersion,
          expectedCycle: state.cycle,
        } as const;
        // The binding moved past the frozen observation, so a plain acceptance
        // is refused by the frozen-input gate.
        await expect(acceptResultAttempt(db, acceptance)).rejects.toThrow(
          "Result inputs changed since submission (an included provider observation is no longer current)",
        );
        // Provider finalization excludes the observation its own confirmation
        // advanced; the review records that later revision while the item keeps
        // the frozen one.
        await db.transaction((tx) =>
          acceptResultAttemptInTransaction(tx, acceptance, {
            frozenInputExclusions: { excludedObservationIds: [acceptedObservationId] },
          }),
        );
        const view = await loadTaskResultViews(db, seeded.taskId);
        expect(view.winningAcceptedResult?.attempts[0]?.items[0]?.providerRevision).toMatchObject({
          documentRevisionId: secondRevisionId,
          providerRevisionToken: "provider-r2",
        });
        expect(
          view.winningAcceptedResult?.attempts[0]?.reviews.at(-1)?.acceptedProviderRevision,
        ).toMatchObject({
          observationId: acceptedObservationId,
          documentRevisionId: thirdRevisionId,
          documentVersion: 3,
          providerRevisionToken: "provider-r3",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("linked child supporting evidence", () => {
  it("collects frozen task, accepted Result and artifact supporting sources for linked children", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const parent = await scaffoldTask(db, { withWorker: false });
      await updateTaskPolicy(db, parent.taskId, { kind: "collab", deliveryCode: "not_required" });
      const child = await scaffoldTask(db, {
        accountId: parent.accountId,
        userId: parent.userId,
        withWorker: false,
      });
      await db
        .update(tasks)
        .set({ parentTaskId: parent.taskId, title: "private linked child" })
        .where(eq(tasks.id, child.taskId));
      const linkId = ulid();
      await db.insert(projectLinks).values({
        id: linkId,
        accountId: parent.accountId,
        sourceProjectId: parent.projectId,
        targetProjectId: child.projectId,
      });
      const admission = await db.transaction((tx) =>
        insertChildAdmission(tx, {
          id: ulid(),
          accountId: parent.accountId,
          parentTaskId: parent.taskId,
          parentTaskIdentity: parent.taskId,
          childTaskId: child.taskId,
          childTaskIdentity: child.taskId,
          childNumber: child.taskNumber,
          sourceProjectId: parent.projectId,
          sourceProjectIdentity: parent.projectId,
          targetProjectId: child.projectId,
          targetProjectIdentity: child.projectId,
          principalUserId: parent.userId,
          admissionSource: {
            kind: "collab_parent",
            parentTaskId: parent.taskId,
            principalSource: { sourceTaskId: parent.taskId, loopRevisionId: null },
            createCommandId: "child:one",
            requestHash: "child:hash",
          },
        }),
      );
      const resultId = ulid();
      const attemptId = ulid();
      await db.insert(taskResults).values({
        id: resultId,
        projectId: parent.projectId,
        taskId: parent.taskId,
        cycle: 1,
        number: 1,
      });
      await db.insert(resultAttempts).values({
        id: attemptId,
        resultId,
        projectId: parent.projectId,
        taskId: parent.taskId,
        cycle: 1,
        attemptNumber: 1,
        commandId: "frozen-support",
        summary: "hub summary",
        requestHash: "a".repeat(64),
        validationRequired: false,
      });
      await db
        .update(taskResults)
        .set({ currentAttemptId: attemptId })
        .where(eq(taskResults.id, resultId));
      const childResultId = ulid();
      await db.insert(taskResults).values({
        id: childResultId,
        projectId: child.projectId,
        taskId: child.taskId,
        cycle: 1,
        number: 1,
        state: "accepted",
        acceptanceCause: "historical_success",
        acceptedAt: new Date(),
      });
      const artifactId = ulid();
      await db.insert(artifacts).values({
        seq: 4,
        id: artifactId,
        projectId: parent.projectId,
        taskId: parent.taskId,
        type: "task",
        title: "private pointer",
        refData: { child_admission_id: admission.id },
      });
      await db.insert(resultItems).values([
        {
          id: ulid(),
          projectId: parent.projectId,
          attemptId,
          position: 0,
          registeredType: "task",
          role: "supporting",
          title: "private linked task",
          directTaskId: parent.taskId,
          displayMetadata: {
            sourceKind: "linked_child",
            childTaskId: child.taskId,
            childProjectId: child.projectId,
            childProjectSlug: child.projectSlug,
            outcome: null,
            childAdmissionId: admission.id,
            task: formatTaskRef(child.projectSlug, 1),
          },
        },
        {
          id: ulid(),
          projectId: parent.projectId,
          attemptId,
          position: 1,
          registeredType: "task",
          role: "supporting",
          title: "private accepted Result",
          directTaskId: parent.taskId,
          displayMetadata: {
            sourceKind: "linked_child",
            childTaskId: child.taskId,
            childProjectId: child.projectId,
            childProjectSlug: child.projectSlug,
            outcome: null,
            acceptedResult: formatResultRef(child.projectSlug, 1),
            childAdmissionId: admission.id,
            task: formatTaskRef(child.projectSlug, 1),
          },
        },
        {
          id: ulid(),
          projectId: parent.projectId,
          attemptId,
          position: 2,
          registeredType: "artifact",
          role: "supporting",
          title: "private artifact snapshot",
          artifactTaskId: parent.taskId,
          artifactId,
          displayMetadata: {
            artifactSnapshot: {
              title: "private snapshot",
              taskId: parent.taskId,
              type: "task",
              refData: { child_admission_id: admission.id, target_task_id: child.taskId },
            },
          },
        },
      ]);
      const collectedAttemptId = ulid();
      await db.insert(resultAttempts).values({
        id: collectedAttemptId,
        resultId,
        projectId: parent.projectId,
        taskId: parent.taskId,
        cycle: 1,
        attemptNumber: 2,
        commandId: "discover-linked-support",
        summary: "hub evidence",
        requestHash: "b".repeat(64),
        validationRequired: false,
      });
      const collected = await collectResultItems(db, {
        projectId: parent.projectId,
        taskId: parent.taskId,
        attemptId: collectedAttemptId,
        policy: await resolveResultPolicy(db, parent.taskId),
        include: [],
        exclude: [],
        previousAttempt: null,
        repository: {
          kind: "repository_snapshot",
          branch: "hub-evidence",
          headSha: "a".repeat(40),
          provider: null,
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: null,
        },
        expectedCycle: 1,
      });
      const linked = collected.filter((item) => item.displayMetadata.sourceKind === "linked_child");
      expect(linked).toHaveLength(2);
      expect(
        linked.every((item) => item.directTaskId === parent.taskId && item.role === "supporting"),
      ).toBe(true);
      expect(
        linked.every(
          (item) =>
            item.displayMetadata.task === formatTaskRef(child.projectSlug, child.taskNumber),
        ),
      ).toBe(true);
      expect(
        linked.some(
          (item) => item.displayMetadata.acceptedResult === formatResultRef(child.projectSlug, 1),
        ),
      ).toBe(true);
      await db.insert(resultItems).values(collected);
      const view = () =>
        loadResultAttemptView(db, { taskId: parent.taskId, attemptId, validationRequired: false });
      expect(JSON.stringify(await view())).toContain("private linked task");
      expect((await view()).items[0]?.displayMetadata.task).toBe(
        formatTaskRef(child.projectSlug, child.taskNumber),
      );
      await expect(
        collectResultItems(db, {
          projectId: parent.projectId,
          taskId: parent.taskId,
          attemptId: ulid(),
          policy: await resolveResultPolicy(db, parent.taskId),
          include: [],
          exclude: [],
          previousAttempt: null,
          repository: null,
          expectedCycle: 1,
        }),
      ).rejects.toThrow(/primary|durable/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
