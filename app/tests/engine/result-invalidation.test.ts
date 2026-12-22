import { updateTaskPolicy } from "../helpers/fixtures";
import { and, eq, asc, inArray, isNull, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { formatDocumentRevisionRef, formatResultRef } from "@/lib/unc-ref";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  resultAttempts,
  resultInputInvalidationIntents,
  resultItems,
  runtimes,
  taskEffects,
  taskCardChanges,
  taskResults,
  taskStates,
  tasks,
  validations,
  validationRounds,
  documents,
  integrationActionReceipts,
} from "@/server/db/schema";
import {
  findFrozenInputChange,
  invalidateChangedFrozenResultInputs,
} from "@/server/engine/results/invalidation";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { resultDocumentApplicationActionId } from "@/server/engine/results/goal-document-publication-schema";
import { insertArtifact } from "@/server/engine/artifacts";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import {
  mcpCreateDocument,
  mcpUpdateDocument,
  createDocumentAsHuman,
  saveDocumentAsHuman,
} from "@/server/engine/documents";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldCollabChildAdmission,
  scaffoldTask,
} from "../helpers/fixtures";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  drainAllResultInputInvalidationIntents,
  seedSubmittedResultV2,
  seedSubmittedResult,
} from "../helpers/result-fixtures";
import { openRound } from "@/server/engine/validation-rounds";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import {
  armObservationInvalidationIntent,
  armResultInputInvalidationIntent,
  drainResultInputInvalidationIntents,
  RESULT_INPUT_INVALIDATION_TASKS_PER_INTENT,
} from "@/server/engine/results/input-invalidation-intents";
import {
  acceptResultAttempt,
  maybeAutoAcceptResultAttempt,
  requestResultChangesAs,
} from "@/server/engine/results/review";
import { type AppDb } from "@/server/db/client";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";

describe("result-input-invalidation", () => {
  function resultIdentity(view: { resultId: string; attemptId: string }) {
    return { resultId: view.resultId, attemptId: view.attemptId };
  }

  describe("Result frozen input invalidation", () => {
    it("invalidates for a new proposal, replays once, and reuses both proposals on resubmission", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 26_790,
          taskSlug: "proposal-invalidates-result",
        });
        const integration = await seedSlackIntegration(db, scaffold);
        await bindTaskToSlackConversation(db, scaffold, integration.binding);
        const session = buildMcpSession(scaffold, "coordinator", {
          isSlackTask: true,
          taskOrigin: "channel",
          taskDeliveryCode: "not_required",
        });

        const original = await createDocumentProposal(
          db,
          session,
          {
            title: "Original proposal",
            body: "Original body.",
            rationale: "Include the first proposal.",
          },
          documentProposalMutationCommand(session, "create_document", "original"),
        );
        const submitted = await commitResultSubmission(db, {
          taskId: scaffold.taskId,
          projectId: scaffold.projectId,
          coordinatorAgentId: scaffold.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: "proposal-invalidation-first-result",
            summary: "Submit the original proposal.",
            include: [original.result_ref],
          },
          repository: null,
        });
        const cardsBeforeProposal = await db
          .select()
          .from(taskCardChanges)
          .where(eq(taskCardChanges.taskId, scaffold.taskId));
        const command = documentProposalMutationCommand(session, "create_document", "new");
        const newer = await createDocumentProposal(
          db,
          session,
          {
            title: "New proposal",
            body: "New body.",
            rationale: "Add work after submission.",
          },
          command,
        );

        expect(
          (
            await db
              .select({ state: resultAttempts.state })
              .from(resultAttempts)
              .where(eq(resultAttempts.id, submitted.attemptId))
          )[0]?.state,
        ).toBe("invalidated");
        expect(
          await db
            .select()
            .from(taskCardChanges)
            .where(eq(taskCardChanges.taskId, scaffold.taskId)),
        ).toHaveLength(cardsBeforeProposal.length + 2);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "ResultInvalidated")),
            ),
        ).toHaveLength(1);

        const cardCountAfterInvalidation = (
          await db.select().from(taskCardChanges).where(eq(taskCardChanges.taskId, scaffold.taskId))
        ).length;
        await expect(
          createDocumentProposal(
            db,
            session,
            {
              title: "New proposal",
              body: "New body.",
              rationale: "Add work after submission.",
            },
            command,
          ),
        ).resolves.toEqual(newer);
        expect(
          await db
            .select()
            .from(taskCardChanges)
            .where(eq(taskCardChanges.taskId, scaffold.taskId)),
        ).toHaveLength(cardCountAfterInvalidation);

        const replacement = await commitResultSubmission(db, {
          taskId: scaffold.taskId,
          projectId: scaffold.projectId,
          coordinatorAgentId: scaffold.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: "proposal-invalidation-replacement-result",
            summary: "Submit every proposal after invalidation.",
            include: [original.result_ref, newer.result_ref],
          },
          repository: null,
        });
        expect(replacement.attemptId).not.toBe(submitted.attemptId);
        expect(
          await db
            .select()
            .from(resultItems)
            .where(eq(resultItems.attemptId, replacement.attemptId)),
        ).toHaveLength(2);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not record another invalidation for an already-invalidated or accepted attempt", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 26_791,
          taskSlug: "proposal-noop-result",
        });
        const integration = await seedSlackIntegration(db, scaffold);
        await bindTaskToSlackConversation(db, scaffold, integration.binding);
        const session = buildMcpSession(scaffold, "coordinator", {
          isSlackTask: true,
          taskOrigin: "channel",
          taskDeliveryCode: "not_required",
        });
        const submitted = await seedSubmittedResultV2(db, scaffold.taskId);

        const proposal = (index: number) =>
          createDocumentProposal(
            db,
            session,
            {
              title: `Proposal ${String(index)}`,
              body: "Body.",
              rationale: "Exercise proposal invalidation state handling.",
            },
            documentProposalMutationCommand(session, "create_document", index),
          );
        await proposal(1);
        await proposal(2);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "ResultInvalidated")),
            ),
        ).toHaveLength(1);

        await db
          .update(resultAttempts)
          .set({ state: "accepted" })
          .where(eq(resultAttempts.id, submitted.attemptId));
        await db
          .update(taskResults)
          .set({
            state: "accepted",
            acceptanceCause: "automatic_acceptance",
            acceptedAt: new Date(),
          })
          .where(eq(taskResults.id, submitted.resultId));
        const cardsBeforeAcceptedProposal = (
          await db.select().from(taskCardChanges).where(eq(taskCardChanges.taskId, scaffold.taskId))
        ).length;
        await proposal(3);
        expect(
          await db
            .select()
            .from(taskCardChanges)
            .where(eq(taskCardChanges.taskId, scaffold.taskId)),
        ).toHaveLength(cardsBeforeAcceptedProposal + 1);
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "ResultInvalidated")),
            ),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps a goal Result submitted when an existing child's Result is accepted later", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const goal = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 26_811,
          taskSlug: "goal-parent-inputs",
        });
        await updateTaskPolicy(db, goal.taskId, {
          kind: "goal",
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        });
        await db
          .update(taskStates)
          .set({ phase: "assess", assessMode: "deliverable" })
          .where(eq(taskStates.taskId, goal.taskId));
        const child = await scaffoldTask(db, {
          accountId: goal.accountId,
          userId: goal.userId,
          withWorker: false,
          taskNumber: 26_812,
          taskSlug: "goal-parent-existing-child",
        });
        // A direct child a member can accept; the goal-child path needs its goalie.
        await updateTaskPolicy(db, child.taskId, {
          projectId: goal.projectId,
          relatedTaskId: goal.taskId,
          deliveryCode: "not_required",
        });
        child.projectId = goal.projectId;

        const submitted = await commitResultSubmission(db, {
          taskId: goal.taskId,
          projectId: goal.projectId,
          coordinatorAgentId: goal.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: "goal-parent-before-child-acceptance",
            summary: "Goal summary before the child is accepted",
            include: [],
          },
          repository: null,
        });
        const frozenTypes = (
          await db.select().from(resultItems).where(eq(resultItems.attemptId, submitted.attemptId))
        ).map((item) => item.registeredType);
        expect(frozenTypes).toContain("task");
        expect(frozenTypes).not.toContain("related_result");

        const childResult = await seedSubmittedResult(db, child.taskId, "Child after the freeze");
        await acceptResultAttempt(db, {
          taskId: child.taskId,
          resultId: childResult.resultId,
          attemptId: childResult.attemptId,
          actor: { kind: "user", id: goal.userId },
          decision: "accept",
          commandId: "accept-goal-child-after-freeze",
        });
        expect(
          (await db.select().from(taskResults).where(eq(taskResults.id, childResult.resultId)))[0]
            ?.state,
        ).toBe("accepted");

        expect(
          (
            await db.select().from(resultAttempts).where(eq(resultAttempts.id, submitted.attemptId))
          )[0]?.state,
        ).toBe("submitted");
        await expect(
          invalidateChangedFrozenResultInputs(db, {
            taskId: goal.taskId,
            attemptId: submitted.attemptId,
          }),
        ).resolves.toBe(false);
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, goal.taskId), eq(events.eventType, "ResultInvalidated"))),
        ).toHaveLength(0);
        // The acceptance gate's predicate: no frozen input changed.
        await expect(
          db.transaction(async (tx) => {
            const [attempt] = await tx
              .select()
              .from(resultAttempts)
              .where(eq(resultAttempts.id, submitted.attemptId));
            if (!attempt) throw new Error("goal attempt missing");
            return findFrozenInputChange(tx, attempt);
          }),
        ).resolves.toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("accepts a parent's submitted Result after an existing child's Result is accepted", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const parent = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 26_813,
          taskSlug: "ordinary-parent-inputs",
        });
        await updateTaskPolicy(db, parent.taskId, { deliveryCode: "not_required" });
        const child = await scaffoldTask(db, {
          accountId: parent.accountId,
          userId: parent.userId,
          withWorker: false,
          taskNumber: 26_814,
          taskSlug: "ordinary-parent-existing-child",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: parent.projectId,
          relatedTaskId: parent.taskId,
          deliveryCode: "not_required",
        });
        const parentResult = await seedSubmittedResult(
          db,
          parent.taskId,
          "Parent before the child",
        );
        const childResult = await seedSubmittedResult(db, child.taskId, "Child after the freeze");
        await acceptResultAttempt(db, {
          taskId: child.taskId,
          resultId: childResult.resultId,
          attemptId: childResult.attemptId,
          actor: { kind: "user", id: parent.userId },
          decision: "accept",
          commandId: "accept-ordinary-child-after-freeze",
        });

        await acceptResultAttempt(db, {
          taskId: parent.taskId,
          resultId: parentResult.resultId,
          attemptId: parentResult.attemptId,
          actor: { kind: "user", id: parent.userId },
          decision: "accept",
          commandId: "accept-ordinary-parent-after-child",
        });
        expect(
          (
            await db
              .select()
              .from(resultAttempts)
              .where(eq(resultAttempts.id, parentResult.attemptId))
          )[0]?.state,
        ).toBe("accepted");
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, parent.taskId), eq(events.eventType, "ResultInvalidated")),
            ),
        ).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps a collab Result submitted when a linked child in another project is accepted later", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { parent, child } = await scaffoldCollabChildAdmission(db);
        await updateTaskPolicy(db, parent.taskId, { resultRequirement: "required" });
        await db
          .update(tasks)
          .set({ relatedTaskId: parent.taskId })
          .where(eq(tasks.id, child.taskId));
        const document = await createDocumentAsHuman(
          db,
          { projectId: parent.projectId, userId: parent.userId },
          {
            placement: "task",
            taskId: parent.taskId,
            title: "Collab report",
            kind: "general",
            body: "Report.",
            rationale: "Primary input.",
          },
        );
        const submit = (commandId: string) =>
          commitResultSubmission(db, {
            taskId: parent.taskId,
            projectId: parent.projectId,
            coordinatorAgentId: parent.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 1,
            request: { commandId, summary: commandId, include: [document.resultRef] },
            repository: null,
          });
        const submitted = await submit("collab-before-linked-acceptance");
        const acceptedRef = () =>
          db
            .select({ displayMetadata: resultItems.displayMetadata })
            .from(resultItems)
            .where(eq(resultItems.attemptId, submitted.attemptId))
            .then((rows) => rows.flatMap((row) => row.displayMetadata.acceptedResult ?? []));
        expect(await acceptedRef()).toEqual([]);

        const childResult = await seedSubmittedResult(
          db,
          child.taskId,
          "Linked child after the parent freeze",
        );
        await acceptResultAttempt(db, {
          taskId: child.taskId,
          resultId: childResult.resultId,
          attemptId: childResult.attemptId,
          actor: { kind: "user", id: child.userId },
          decision: "accept",
          commandId: "accept-linked-child-after-freeze",
        });
        expect(
          (await db.select().from(taskResults).where(eq(taskResults.id, childResult.resultId)))[0]
            ?.state,
        ).toBe("accepted");

        expect(
          (
            await db.select().from(resultAttempts).where(eq(resultAttempts.id, submitted.attemptId))
          )[0]?.state,
        ).toBe("submitted");
        expect(
          await db
            .select()
            .from(events)
            .where(
              and(eq(events.taskId, parent.taskId), eq(events.eventType, "ResultInvalidated")),
            ),
        ).toHaveLength(0);
        // The submitted attempt keeps the child as frozen at submission.
        expect(await acceptedRef()).toEqual([]);
        await requestResultChangesAs(db, {
          taskId: parent.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actor: { kind: "user", id: parent.userId },
          feedback: "Include the accepted child.",
          commandId: "collab-send-back-after-linked-acceptance",
        });
        const resubmitted = await submit("collab-after-linked-acceptance");
        expect(
          resubmitted.items.flatMap((item) =>
            item.displayMetadata.sourceKind === "linked_child"
              ? [item.displayMetadata.acceptedResult ?? null]
              : [],
          ),
        ).toContain(formatResultRef(child.projectSlug, 1));

        // A parent submission that waited on the child's acceptance starts
        // first: the frozen child and Result can be newer than submitted_at.
        const submittedAt = sql`(SELECT ${resultAttempts.submittedAt} + interval '1 second' FROM ${resultAttempts} WHERE ${resultAttempts.id} = ${resubmitted.attemptId})`;
        await db.update(tasks).set({ createdAt: submittedAt }).where(eq(tasks.id, child.taskId));
        await db
          .update(taskResults)
          .set({ acceptedAt: submittedAt })
          .where(eq(taskResults.taskId, child.taskId));
        await expect(
          invalidateChangedFrozenResultInputs(db, { taskId: parent.taskId }),
        ).resolves.toBe(false);
        expect(
          (
            await db
              .select()
              .from(resultAttempts)
              .where(eq(resultAttempts.id, resubmitted.attemptId))
          )[0]?.state,
        ).toBe("submitted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves a Result submitted when its task confirms a receipt owned by another project", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const acting = await scaffoldTask(db, { withWorker: false });
        await updateTaskPolicy(db, acting.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        });
        const owner = await scaffoldTask(db, {
          accountId: acting.accountId,
          userId: acting.userId,
          withWorker: false,
        });
        const document = await createDocumentAsHuman(
          db,
          { projectId: acting.projectId, userId: acting.userId },
          {
            placement: "task",
            taskId: acting.taskId,
            title: "Report",
            kind: "general",
            body: "Report.",
            rationale: "Primary input.",
          },
        );
        const submitted = await commitResultSubmission(db, {
          taskId: acting.taskId,
          projectId: acting.projectId,
          coordinatorAgentId: acting.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: "before-cross-project-receipt",
            summary: "Report",
            include: [document.resultRef],
          },
          repository: null,
        });
        const integration = await seedSlackIntegration(db, owner);
        await db.insert(integrationActionReceipts).values({
          id: ulid(),
          accountId: owner.accountId,
          projectId: owner.projectId,
          accountIntegrationId: integration.integration.id,
          projectIntegrationId: integration.binding.id,
          idempotencyKey: "cross-project-canvas-write",
          authorizingUserId: acting.userId,
          actingTaskProjectId: acting.projectId,
          taskId: acting.taskId,
          providerOperation: "document_write",
          target: "canvas-owned-by-another-project",
          targetKind: "external",
          preparedPayloadHash: "b".repeat(64),
          confirmedProviderIdentity: "canvas-write-1",
          state: "confirmed",
          confirmedAt: new Date(Date.now() + 60_000),
        });

        await expect(
          invalidateChangedFrozenResultInputs(db, { taskId: acting.taskId }),
        ).resolves.toBe(false);
        expect(
          (
            await db.select().from(resultAttempts).where(eq(resultAttempts.id, submitted.attemptId))
          )[0]?.state,
        ).toBe("submitted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps a Result submitted through its own document application's confirmed receipts", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const task = await scaffoldTask(db, { withWorker: false });
        await updateTaskPolicy(db, task.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        });
        const document = await createDocumentAsHuman(
          db,
          { projectId: task.projectId, userId: task.userId },
          {
            placement: "task",
            taskId: task.taskId,
            title: "Report",
            kind: "general",
            body: "Report.",
            rationale: "Primary input.",
          },
        );
        const submitted = await commitResultSubmission(db, {
          taskId: task.taskId,
          projectId: task.projectId,
          coordinatorAgentId: task.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: "before-own-application-receipt",
            summary: "Report",
            include: [document.resultRef],
          },
          repository: null,
        });
        const integration = await seedSlackIntegration(db, task);
        const confirmReceipt = (idempotencyKey: string) =>
          db.insert(integrationActionReceipts).values({
            id: ulid(),
            accountId: task.accountId,
            projectId: task.projectId,
            accountIntegrationId: integration.integration.id,
            projectIntegrationId: integration.binding.id,
            idempotencyKey,
            authorizingUserId: task.userId,
            actingTaskProjectId: task.projectId,
            taskId: task.taskId,
            providerOperation: "document_write",
            target: `canvas-${idempotencyKey}`,
            targetKind: "external",
            preparedPayloadHash: "c".repeat(64),
            confirmedProviderIdentity: `write-${idempotencyKey}`,
            state: "confirmed",
            confirmedAt: new Date(Date.now() + 60_000),
          });
        const attemptState = async () =>
          (
            await db.select().from(resultAttempts).where(eq(resultAttempts.id, submitted.attemptId))
          )[0]?.state;

        // An accept's document application writes the attempt's proposals and
        // confirms their receipts before the accept commits; an unrelated
        // invalidation check in that window must not count them.
        await confirmReceipt(resultDocumentApplicationActionId(submitted.attemptId, "proposal-1"));
        await confirmReceipt(
          resultDocumentApplicationActionId(submitted.attemptId, "proposal-2", {
            goalTaskId: "goal-task",
            headId: "goal-head",
            documentId: document.id,
            proposalId: "proposal-2",
            generation: 1,
          }),
        );
        await expect(
          invalidateChangedFrozenResultInputs(db, { taskId: task.taskId }),
        ).resolves.toBe(false);
        expect(await attemptState()).toBe("submitted");

        await confirmReceipt("agent-canvas-write-after-submission");
        await expect(
          invalidateChangedFrozenResultInputs(db, { taskId: task.taskId }),
        ).resolves.toBe(true);
        expect(await attemptState()).toBe("invalidated");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("recycles a goalie-owned child validator and runs the later attempt on a fresh instance", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const goal = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 26_801,
          taskSlug: "invalidation-goal",
        });
        await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
        const child = await scaffoldTask(db, {
          accountId: goal.accountId,
          userId: goal.userId,
          withWorker: false,
          taskNumber: 26_802,
          taskSlug: "invalidation-child",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: goal.projectId,
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
        });
        child.projectId = goal.projectId;
        const topology = await createValidatorTopology(db, goal, {
          freezeExecution: true,
          count: 1,
          executionGenerations: [3],
        });
        const validator = topology.validators[0];
        if (!validator) throw new Error("goal validator missing");
        const { runtimeId } = await createTestRuntime(db, {
          accountId: goal.accountId,
        });
        // Asleep, so placeable: the later attempt's instance is born on it.
        await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
        const first = await seedSubmittedResultV2(db, child.taskId);
        await db.insert(resultItems).values({
          id: "goal-child-first-item",
          projectId: goal.projectId,
          attemptId: first.attemptId,
          position: 0,
          registeredType: "goal_child_snapshot",
          role: "primary",
          title: "Goal child snapshot",
          displayMetadata: {
            branch: "unc/invalidation-child/coordinator",
            headSha: "8".repeat(40),
          },
          snapshotSourceTaskId: child.taskId,
          snapshotBranch: "unc/invalidation-child/coordinator",
          snapshotHeadSha: "8".repeat(40),
        });
        const opened = await openRound(db, {
          target: {
            kind: "result",
            taskId: child.taskId,
            resultId: first.resultId,
            attemptId: first.attemptId,
          },
          requester: {
            kind: "goalie",
            validatorOwnerTaskId: goal.taskId,
            requesterTaskId: goal.taskId,
            requestedByAgentId: goal.coordinator.id,
          },
          passes: [
            {
              roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
              assignment: "Review the first child attempt",
            },
          ],
        });
        const oldPass = opened.validations[0];
        if (!oldPass) throw new Error("goalie pass missing");
        await db
          .update(agents)
          .set({
            runtimeId,
            state: "working",
            pid: 808,
            executionGeneration: 3,
            turnIncarnationId: "80000000-0000-4000-8000-000000000003",
            sessionId: "goalie-validator-old-session",
            promptSnapshot: "old child review",
            promptSnapshotFingerprint: {
              version: 1,
              audience: "validator",
              agentConfig: { type: "claude", model: "opus", effort: null },
            },
          })
          .where(eq(agents.id, validator.agent.id));
        const [firstAttempt] = await db
          .select({ submittedAt: resultAttempts.submittedAt })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, first.attemptId));
        if (!firstAttempt) throw new Error("goal-child attempt missing");

        await insertArtifact(db, {
          id: "goal-child-late-artifact",
          taskId: child.taskId,
          type: "file",
          title: "Late child output",
          refData: { filename: "late-child-output" },
          createdAt: new Date(firstAttempt.submittedAt.getTime() + 1_000),
        });

        expect(
          (
            await db.select().from(validationRounds).where(eq(validationRounds.id, opened.roundId))
          )[0],
        ).toMatchObject({ status: "cancelled" });
        expect(
          (await db.select().from(validations).where(eq(validations.id, oldPass.validationId)))[0],
        ).toMatchObject({ status: "cancelled", reservedRuntimeId: null });
        const [stopping] = await db.select().from(agents).where(eq(agents.id, validator.agent.id));
        expect(stopping).toMatchObject({
          taskId: goal.taskId,
          sessionId: "goalie-validator-old-session",
          validatorRecycleToken: `validator:${String(validator.agent.id)}:recycle:3`,
          validatorRecycleStopConfirmedAt: null,
        });
        expect(
          await db
            .select()
            .from(taskEffects)
            .where(
              and(
                eq(taskEffects.taskId, goal.taskId),
                eq(taskEffects.effectKind, "runtime_stop"),
                eq(taskEffects.agentId, String(validator.agent.id)),
              ),
            ),
        ).toHaveLength(1);

        const replacementAttemptId = "goal-child-replacement-attempt";
        const [oldItem] = await db
          .select()
          .from(resultItems)
          .where(eq(resultItems.attemptId, first.attemptId));
        if (!oldItem) throw new Error("goal-child snapshot missing");
        await db.insert(resultAttempts).values({
          id: replacementAttemptId,
          projectId: goal.projectId,
          taskId: child.taskId,
          resultId: first.resultId,
          cycle: 1,
          attemptNumber: 2,
          coordinatorAgentId: child.coordinator.id,
          commandId: "goal-child-replacement",
          summary: "Fresh child attempt",
          requestHash: "9".repeat(64),
          validationRequired: false,
        });
        await db.insert(resultItems).values({
          ...oldItem,
          id: "goal-child-replacement-item",
          attemptId: replacementAttemptId,
          snapshotHeadSha: "9".repeat(40),
        });
        await db
          .update(taskResults)
          .set({ currentAttemptId: replacementAttemptId })
          .where(eq(taskResults.id, first.resultId));
        await db
          .update(taskStates)
          .set({ phase: "assess", assessMode: "deliverable" })
          .where(eq(taskStates.taskId, child.taskId));
        await db
          .update(agents)
          .set({
            executionGeneration: 4,
            validatorRecycleStopConfirmedAt: new Date(),
            state: "unknown",
            pid: null,
          })
          .where(eq(agents.id, validator.agent.id));

        const replacement = await openRound(db, {
          target: {
            kind: "result",
            taskId: child.taskId,
            resultId: first.resultId,
            attemptId: replacementAttemptId,
          },
          requester: {
            kind: "goalie",
            validatorOwnerTaskId: goal.taskId,
            requesterTaskId: goal.taskId,
            requestedByAgentId: goal.coordinator.id,
          },
          passes: [
            {
              roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
              assignment: "Review the fresh child attempt",
            },
          ],
        });
        const replacementPass = replacement.validations[0];
        expect(replacementPass).toMatchObject({ status: "running" });
        expect(replacementPass?.validatorAgentId).not.toBe(validator.agent.id);
        expect(
          (
            await db
              .select()
              .from(agents)
              .where(eq(agents.id, replacementPass?.validatorAgentId ?? -1))
          )[0],
        ).toMatchObject({ taskId: goal.taskId, roleId: validator.roleId, instanceIndex: 2 });
        expect(
          (await db.select().from(agents).where(eq(agents.id, validator.agent.id)))[0],
        ).toMatchObject({ executionGeneration: 4, sessionId: "goalie-validator-old-session" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("drops the stale invalidation notice when a replacement Result becomes current", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          taskNumber: 2670,
          taskSlug: "result-input-invalidation",
          coordinatorState: "idle",
        });
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        });
        const submitted = resultIdentity(
          await commitResultSubmission(db, {
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            coordinatorAgentId: seeded.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 1,
            request: {
              commandId: "frozen-input-result",
              summary: "Review this exact attempt",
              include: [],
            },
            repository: null,
          }),
        );
        const [attempt] = await db
          .select({ submittedAt: resultAttempts.submittedAt })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        if (!attempt) throw new Error("attempt missing");
        await insertArtifact(db, {
          id: "artifact-before-result",
          taskId: seeded.taskId,
          type: "file",
          title: "Older output",
          refData: { filename: "older-output" },
          createdAt: new Date(attempt.submittedAt.getTime() - 1_000),
        });
        await expect(
          invalidateChangedFrozenResultInputs(db, {
            taskId: seeded.taskId,
            attemptId: submitted.attemptId,
          }),
        ).resolves.toBe(false);
        const [beforeInvalidation] = await db
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, seeded.taskId));
        await insertArtifact(db, {
          id: "artifact-after-result",
          taskId: seeded.taskId,
          type: "file",
          title: "New output",
          refData: { filename: "new-output" },
          createdAt: new Date(attempt.submittedAt.getTime() + 1_000),
        });
        const [afterInvalidation] = await db
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, seeded.taskId));
        expect(afterInvalidation?.cardChangeSeq).toBe((beforeInvalidation?.cardChangeSeq ?? 0) + 1);

        await expect(
          invalidateChangedFrozenResultInputs(db, {
            taskId: seeded.taskId,
            attemptId: submitted.attemptId,
          }),
        ).resolves.toBe(false);

        const [invalidated] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        expect(invalidated?.state).toBe("invalidated");
        await expect(resolveTaskState(db, seeded.taskId)).resolves.toMatchObject({
          phase: "execute",
          deliverableReviewOwner: null,
        });
        expect(
          await db
            .select({ id: events.id })
            .from(events)
            .where(
              and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultInvalidated")),
            ),
        ).toHaveLength(1);
        const replacement = resultIdentity(
          await commitResultSubmission(db, {
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            coordinatorAgentId: seeded.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 1,
            request: {
              commandId: "replacement-after-invalidation",
              summary: "Replacement attempt",
              include: [],
            },
            repository: null,
          }),
        );
        expect(replacement.attemptId).not.toBe(submitted.attemptId);
        await expect(
          invalidateChangedFrozenResultInputs(db, {
            taskId: seeded.taskId,
            attemptId: submitted.attemptId,
          }),
        ).resolves.toBe(false);
        const [replacementAttempt] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, replacement.attemptId));
        expect(replacementAttempt?.state).toBe("submitted");
        const staleNotice = eq(
          pendingAgentInputs.notificationId,
          `result-invalidated:${submitted.attemptId}`,
        );
        expect(await db.select().from(pendingAgentInputs).where(staleNotice)).toHaveLength(1);
        // `ResultInvalidated` is a lifecycle fact the transcript skips, so the
        // notice the coordinator reads owes the chat a row of its own.
        const notices = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, seeded.taskId), eq(events.eventType, "SystemInput")));
        expect(notices).toHaveLength(1);
        const noticePayload = notices[0]?.payload;
        if (noticePayload?.type !== "SystemInput") throw new Error("expected a SystemInput");
        expect(noticePayload.kind).toBe("result_invalidated_notice");
        expect(noticePayload.text).toContain("Your submitted Result is invalid because");
        expect(notices[0]?.agentId).toBe(seeded.coordinator.id);

        const { runtimeId } = await createTestRuntime(db, {
          accountId: seeded.accountId,
        });
        const authority = registerStubRuntimeSocket(runtimeId, []);
        await db
          .update(runtimes)
          .set({
            status: "connected",
            activeConnectionId: authority.connectionId,
            activeConnectionSeq: authority.activeConnectionSeq,
          })
          .where(eq(runtimes.id, runtimeId));
        await db
          .update(agents)
          .set({
            runtimeId,
            state: "idle",
            pid: 42,
            turnIncarnationId: "40000000-0000-4000-8000-000000000001",
          })
          .where(eq(agents.id, seeded.coordinator.id));
        await expect(
          dispatchPendingInputsForAgent(db, seeded.coordinator.id, { authority }),
        ).resolves.toBe("empty");
        expect(await db.select().from(pendingAgentInputs).where(staleNotice)).toEqual([]);
        const [replacementAfterDispatch] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, replacement.attemptId));
        expect(replacementAfterDispatch?.state).toBe("submitted");
      } finally {
        resetRuntimeConnectionsForTests();
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps a goal-child attempt under review when its validator uploads evidence", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const goal = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 26_803,
          taskSlug: "validator-evidence-goal",
        });
        await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
        const child = await scaffoldTask(db, {
          accountId: goal.accountId,
          userId: goal.userId,
          withWorker: false,
          taskNumber: 26_804,
          taskSlug: "validator-evidence-child",
        });
        await updateTaskPolicy(db, child.taskId, {
          projectId: goal.projectId,
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
        });
        child.projectId = goal.projectId;
        const { runtimeId } = await createTestRuntime(db, { accountId: goal.accountId });
        await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
        const topology = await createValidatorTopology(db, goal, {
          freezeExecution: true,
          count: 1,
        });
        const validator = topology.validators[0];
        if (!validator) throw new Error("goal validator missing");
        const submitted = await seedSubmittedResultV2(db, child.taskId);
        await db.insert(resultItems).values({
          id: "validator-evidence-child-item",
          projectId: goal.projectId,
          attemptId: submitted.attemptId,
          position: 0,
          registeredType: "goal_child_snapshot",
          role: "primary",
          title: "Goal child snapshot",
          displayMetadata: {
            branch: "unc/validator-evidence-child/coordinator",
            headSha: "9".repeat(40),
          },
          snapshotSourceTaskId: child.taskId,
          snapshotBranch: "unc/validator-evidence-child/coordinator",
          snapshotHeadSha: "9".repeat(40),
        });
        const opened = await openRound(db, {
          target: {
            kind: "result",
            taskId: child.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
          },
          requester: {
            kind: "goalie",
            validatorOwnerTaskId: goal.taskId,
            requesterTaskId: goal.taskId,
            requestedByAgentId: goal.coordinator.id,
          },
          passes: [
            {
              roleSlug: validator.roleName.toLowerCase().replace(/[^a-z0-9]+/g, "_"),
              assignment: "Review the child attempt",
            },
          ],
        });
        const pass = opened.validations[0];
        if (!pass) throw new Error("goalie pass missing");
        const [attempt] = await db
          .select({ submittedAt: resultAttempts.submittedAt })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        if (!attempt) throw new Error("goal-child attempt missing");
        const passRow = async () =>
          (await db.select().from(validations).where(eq(validations.id, pass.validationId)))[0];
        const attemptState = async () =>
          (
            await db
              .select({ state: resultAttempts.state })
              .from(resultAttempts)
              .where(eq(resultAttempts.id, submitted.attemptId))
          )[0]?.state;
        const livePassStatus = (await passRow())?.status;
        expect(livePassStatus === "running" || livePassStatus === "queued").toBe(true);
        expect((await passRow())?.validatorAgentId).toBe(validator.agent.id);

        await insertArtifact(db, {
          id: "validator-evidence-repro",
          taskId: child.taskId,
          agentId: validator.agent.id,
          type: "file",
          title: "Repro log",
          refData: { filename: "validator-repro.log" },
          createdAt: new Date(attempt.submittedAt.getTime() + 1_000),
        });

        expect(await attemptState()).toBe("submitted");
        expect((await passRow())?.status).toBe(livePassStatus);
        expect(
          (
            await db.select().from(validationRounds).where(eq(validationRounds.id, opened.roundId))
          )[0]?.status,
        ).not.toBe("cancelled");

        await insertArtifact(db, {
          id: "validator-evidence-late-work",
          taskId: child.taskId,
          agentId: child.coordinator.id,
          type: "file",
          title: "Late child output",
          refData: { filename: "late-child-work" },
          createdAt: new Date(attempt.submittedAt.getTime() + 2_000),
        });

        expect(await attemptState()).toBe("invalidated");
        expect((await passRow())?.status).toBe("cancelled");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves the submitted attempt alone when the newer artifact is a memory write", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          taskNumber: 2672,
          taskSlug: "result-memory-artifact",
          coordinatorState: "idle",
        });
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        });
        const submitted = resultIdentity(
          await commitResultSubmission(db, {
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            coordinatorAgentId: seeded.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 1,
            request: {
              commandId: "memory-artifact-result",
              summary: "Memory gardening must not touch this",
              include: [],
            },
            repository: null,
          }),
        );
        const [attempt] = await db
          .select({ submittedAt: resultAttempts.submittedAt })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        if (!attempt) throw new Error("attempt missing");
        const newer = new Date(attempt.submittedAt.getTime() + 1_000);
        for (const type of ["memory-created", "memory-updated", "memory-deleted"] as const) {
          await insertArtifact(db, {
            id: `artifact-${type}`,
            taskId: seeded.taskId,
            type,
            title: "Gardening",
            refData: { memory_seq: 1, description: "Gardening" },
            createdAt: newer,
          });
        }
        await expect(
          invalidateChangedFrozenResultInputs(db, {
            taskId: seeded.taskId,
            attemptId: submitted.attemptId,
          }),
        ).resolves.toBe(false);
        const [survived] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        expect(survived?.state).toBe("submitted");

        // A deliverable artifact at the same instant still stales the attempt —
        // `insertArtifact` runs the probe itself, so the insert is the assertion.
        await insertArtifact(db, {
          id: "artifact-file-after-memory",
          taskId: seeded.taskId,
          type: "file",
          title: "Real output",
          refData: { filename: "real-output" },
          createdAt: newer,
        });
        const [staled] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        expect(staled?.state).toBe("invalidated");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("leaves the submitted attempt alone when the newer commit row is one the reconcile recorded", async () => {
      // `commit_artifact_reconcile` records commits the branch already carried,
      // so the row's `createdAt` is when it was written, not when work landed.
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          taskNumber: 2673,
          taskSlug: "result-reconcile-artifact",
          coordinatorState: "idle",
        });
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        });
        const submitted = resultIdentity(
          await commitResultSubmission(db, {
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            coordinatorAgentId: seeded.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 1,
            request: { commandId: "reconcile-artifact-result", summary: "Frozen", include: [] },
            repository: null,
          }),
        );
        const [attempt] = await db
          .select({ submittedAt: resultAttempts.submittedAt })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        if (!attempt) throw new Error("attempt missing");
        const newer = new Date(attempt.submittedAt.getTime() + 1_000);
        await db.insert(artifacts).values({
          ...(await allocateProjectArtifactSerial(db, seeded.taskId)),
          id: "artifact-reconcile-recorded",
          taskId: seeded.taskId,
          agentId: seeded.coordinator.id,
          type: "commit",
          title: "Recorded by the reconcile",
          refData: {
            sha: "e".repeat(40),
            branch: "b1",
            message: "Recorded by the reconcile",
            reconcileRecorded: true,
          },
          createdAt: newer,
        });
        await expect(
          invalidateChangedFrozenResultInputs(db, {
            taskId: seeded.taskId,
            attemptId: submitted.attemptId,
          }),
        ).resolves.toBe(false);

        // A commit the monitor detected at the same instant still stales it.
        await insertArtifact(db, {
          id: "artifact-commit-after-reconcile",
          taskId: seeded.taskId,
          agentId: seeded.coordinator.id,
          type: "commit",
          title: "New work",
          refData: { sha: "f".repeat(40), branch: "b1", message: "New work" },
          createdAt: newer,
        });
        const [staled] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        expect(staled?.state).toBe("invalidated");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not stale a repository Result over an artifact it never froze", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          taskNumber: 2673,
          taskSlug: "result-repository-artifact",
          coordinatorState: "idle",
        });
        const resultId = "result-repo-artifact";
        const attemptId = "attempt-repo-artifact";
        const submittedAt = new Date(Date.now() - 60_000);
        await db.insert(taskResults).values({
          id: resultId,
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          cycle: 1,
          number: 1,
        });
        await db.insert(resultAttempts).values({
          id: attemptId,
          projectId: seeded.projectId,
          taskId: seeded.taskId,
          resultId,
          cycle: 1,
          attemptNumber: 1,
          coordinatorAgentId: seeded.coordinator.id,
          commandId: `test-result:${attemptId}`,
          summary: "Branch is the deliverable",
          requestHash: "b".repeat(64),
          validationRequired: false,
          submittedAt,
        });
        await db.insert(resultItems).values({
          id: "item-repo-artifact",
          projectId: seeded.projectId,
          attemptId,
          position: 0,
          registeredType: "repository_snapshot",
          role: "primary",
          title: "Repository snapshot",
          displayMetadata: { branch: "unc/t-1/coordinator", headSha: "a".repeat(40) },
          snapshotSourceTaskId: seeded.taskId,
          snapshotBranch: "unc/t-1/coordinator",
          snapshotHeadSha: "a".repeat(40),
        });
        await db
          .update(taskResults)
          .set({ currentAttemptId: attemptId })
          .where(eq(taskResults.id, resultId));

        // A screenshot, a `present_file` snippet, a diff: things an agent makes
        // while its Result sits under review, none of which move the branch the
        // Result froze. Repository attempts are invalidated by ref movement and
        // by nothing else, so the artifact scan does not run for them.
        for (const [id, type] of [
          ["artifact-repo-screenshot", "screenshot"],
          ["artifact-repo-file", "file"],
          ["artifact-repo-snippet", "html-snippet"],
        ] as const) {
          await insertArtifact(db, {
            id,
            taskId: seeded.taskId,
            type,
            title: "Evidence for the reviewer",
            refData: { filename: id },
            createdAt: new Date(submittedAt.getTime() + 1_000),
          });
        }
        await expect(
          invalidateChangedFrozenResultInputs(db, { taskId: seeded.taskId, attemptId }),
        ).resolves.toBe(false);
        const [survived] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, attemptId));
        expect(survived?.state).toBe("submitted");

        // A worker's commit on its own branch is the interesting one: it lands
        // after the freeze and it is real repository work, but it does not move
        // the ref this attempt promised. The ref rule decides that, and it will
        // fire on its own once the work reaches the coordinator's branch.
        // `insertArtifact` runs the check itself as the row lands.
        await insertArtifact(db, {
          id: "artifact-repo-late-commit",
          taskId: seeded.taskId,
          type: "commit",
          title: "Late worker head",
          refData: { sha: "b".repeat(40), branch: "unc/t-1/worker" },
          createdAt: new Date(submittedAt.getTime() + 2_000),
        });
        const [afterCommit] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, attemptId));
        expect(afterCommit?.state).toBe("submitted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("commits the invalidation notice with a spawn owner when the coordinator has no process", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          taskNumber: 2672,
          taskSlug: "result-inv-dead-coordinator",
          coordinatorState: "idle",
        });
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        });
        const submitted = resultIdentity(
          await commitResultSubmission(db, {
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            coordinatorAgentId: seeded.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 1,
            request: {
              commandId: "dead-coordinator-result",
              summary: "Review this exact attempt",
              include: [],
            },
            repository: null,
          }),
        );
        const [attempt] = await db
          .select({ submittedAt: resultAttempts.submittedAt })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        if (!attempt) throw new Error("attempt missing");
        // The coordinator died while its Result waited in review.
        await db
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, seeded.coordinator.id));

        await insertArtifact(db, {
          id: "artifact-after-dead-coordinator",
          taskId: seeded.taskId,
          type: "file",
          title: "New output",
          refData: { filename: "new-output" },
          createdAt: new Date(attempt.submittedAt.getTime() + 1_000),
        });

        await expect(resolveTaskState(db, seeded.taskId)).resolves.toMatchObject({
          phase: "execute",
        });
        const [notice] = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            eq(pendingAgentInputs.notificationId, `result-invalidated:${submitted.attemptId}`),
          );
        expect(notice?.dispatchClaimedAt).toBeNull();
        const requests = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, seeded.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          );
        expect(requests).toHaveLength(1);
        expect(requests[0]?.target).toBe(`${String(seeded.coordinator.id)}:0`);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("invalidates a dormant coordinator's exact attempt when an included document advances", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          taskNumber: 2671,
          taskSlug: "result-document-invalidation",
          coordinatorState: "idle",
        });
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
          validationEffort: "off",
        });
        const session = buildMcpSession(seeded, "coordinator", {
          agentState: "idle",
          taskDeliveryCode: "not_required",
        });
        const document = await mcpCreateDocument(db, session, {
          title: "Frozen document",
          body: "# Frozen\n\nOriginal",
          rationale: "Create frozen Result input",
        });
        const submitted = resultIdentity(
          await commitResultSubmission(db, {
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            coordinatorAgentId: seeded.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 1,
            request: {
              commandId: "frozen-document-result",
              summary: "Review the document",
              include: [formatDocumentRevisionRef(seeded.projectSlug, 1, document.version)],
            },
            repository: null,
          }),
        );
        const [beforeInvalidation] = await db
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, seeded.taskId));

        await mcpUpdateDocument(db, session, {
          document_id: document.wire,
          version: document.version,
          title: "Advanced document",
          rationale: "Advance frozen Result input",
        });
        // The writer arms a durable intent and locks no task; a second drain of
        // the consumed row is a no-op.
        expect(
          await db
            .select({ source: resultInputInvalidationIntents.source })
            .from(resultInputInvalidationIntents)
            .where(eq(resultInputInvalidationIntents.documentId, document.id)),
        ).toEqual([{ source: "document_revision" }]);
        await drainAllResultInputInvalidationIntents(db);

        const [attempt] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        expect(attempt?.state).toBe("invalidated");
        const [afterInvalidation] = await db
          .select({ cardChangeSeq: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, seeded.taskId));
        // The document write publishes its documents slice, then Result
        // invalidation publishes the attempt state and review actions.
        expect(afterInvalidation?.cardChangeSeq).toBe((beforeInvalidation?.cardChangeSeq ?? 0) + 2);
        expect(
          await db
            .select({ id: events.id })
            .from(events)
            .where(
              and(eq(events.taskId, seeded.taskId), eq(events.eventType, "ResultInvalidated")),
            ),
        ).toHaveLength(1);
        expect(
          await db
            .select({ triggeringEventId: pendingAgentInputs.triggeringEventId })
            .from(pendingAgentInputs)
            .where(
              eq(pendingAgentInputs.notificationId, `result-invalidated:${submitted.attemptId}`),
            ),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("result-input-invalidation-intents", () => {
  describe("Result input invalidation intents", () => {
    it("invalidates at most one bounded slice of an intent's tasks per pass and resumes after its cursor", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const taskCount = RESULT_INPUT_INVALIDATION_TASKS_PER_INTENT + 1;
        const owner = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 28_710,
          taskSlug: "bounded-intent-owner",
        });
        const actor = { projectId: owner.projectId, userId: owner.userId };
        const document = await createDocumentAsHuman(db, actor, {
          placement: "library",
          title: "Shared frozen document",
          kind: "general",
          body: "Revision one.",
          rationale: "Freeze one document in many Results.",
        });
        const [frozen] = await db
          .select({ revisionId: documents.currentRevisionId })
          .from(documents)
          .where(eq(documents.id, document.id));
        if (!frozen?.revisionId) throw new Error("frozen revision missing");
        const attemptIds: string[] = [];
        for (let index = 0; index < taskCount; index += 1) {
          const scaffold = await scaffoldTask(db, {
            withWorker: false,
            taskNumber: 28_720 + index,
            taskSlug: `bounded-intent-task-${String(index)}`,
          });
          const seeded = await seedSubmittedResult(
            db,
            scaffold.taskId,
            "Freeze the shared document.",
          );
          await db.insert(resultItems).values({
            id: `item_bounded_${String(index)}`,
            projectId: scaffold.projectId,
            attemptId: seeded.attemptId,
            position: 0,
            registeredType: "document_revision",
            role: "primary",
            title: "Shared frozen document",
            displayMetadata: {},
            documentId: document.id,
            documentRevisionId: frozen.revisionId,
          });
          attemptIds.push(seeded.attemptId);
        }
        await db.transaction(async (tx) => {
          // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the nested savepoint intentionally receives the outer transaction handle, so the producer leaves the intent to the drainer.
          await saveDocumentAsHuman(tx as unknown as AppDb, actor, {
            documentId: document.id,
            version: document.version,
            title: document.title,
            kind: document.kind,
            body: "Revision two.",
            rationale: "Advance the shared document.",
          });
        });
        const attemptStates = async () =>
          (
            await db
              .select({ state: resultAttempts.state })
              .from(resultAttempts)
              .where(inArray(resultAttempts.id, attemptIds))
          ).map((row) => row.state);

        await expect(drainResultInputInvalidationIntents(db)).resolves.toEqual({
          claimed: 1,
          consumed: 0,
          deferred: 1,
          failed: 0,
        });
        expect((await attemptStates()).filter((state) => state === "invalidated")).toHaveLength(
          RESULT_INPUT_INVALIDATION_TASKS_PER_INTENT,
        );
        const [pending] = await db
          .select()
          .from(resultInputInvalidationIntents)
          .where(eq(resultInputInvalidationIntents.documentId, document.id));
        expect(pending).toMatchObject({ consumedAt: null, attempts: 0 });
        expect(pending?.taskCursor).not.toBeNull();
        expect(pending?.availableAt.getTime()).toBeLessThanOrEqual(Date.now());

        await expect(drainResultInputInvalidationIntents(db)).resolves.toEqual({
          claimed: 1,
          consumed: 1,
          deferred: 0,
          failed: 0,
        });
        expect(await attemptStates()).toEqual(attemptIds.map(() => "invalidated"));
      } finally {
        await destroyTestDatabase(pglite);
      }
    }, 120_000);

    it.each([
      { type: "commit", case: "1µs before", createdAt: "2026-10-31 12:00:00.123456+00", n: 0 },
      { type: "file", case: "1µs before", createdAt: "2026-10-31 12:00:00.123456+00", n: 1 },
      { type: "commit", case: "1µs after", createdAt: "2026-10-31 12:00:00.123458+00", n: 2 },
      { type: "file", case: "1µs after", createdAt: "2026-10-31 12:00:00.123458+00", n: 3 },
    ] as const)(
      "accepts a non-repository Result over an unfrozen $type artifact $case its submission in the same millisecond only when it predates it",
      async ({ type, case: when, createdAt, n }) => {
        const accepted = when === "1µs before";
        const { db, pglite } = await createTestDatabase();
        try {
          const scaffold = await scaffoldTask(db, {
            withWorker: false,
            taskNumber: 28_702 + n,
            taskSlug: "microsecond-frozen-gate",
          });
          await updateTaskPolicy(db, scaffold.taskId, { deliveryCode: "not_required" });
          const submitted = await commitResultSubmission(db, {
            taskId: scaffold.taskId,
            projectId: scaffold.projectId,
            coordinatorAgentId: scaffold.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 1,
            request: {
              commandId: "microsecond-result",
              summary: "No repository primary.",
              include: [],
            },
            repository: null,
          });
          await db
            .update(resultAttempts)
            .set({ submittedAt: sql`'2026-10-31 12:00:00.123457+00'::timestamptz` })
            .where(eq(resultAttempts.id, submitted.attemptId));
          await db.insert(artifacts).values({
            seq: 2,
            id: ulid(),
            taskId: scaffold.taskId,
            agentId: scaffold.coordinator.id,
            type,
            title: `${type} aaaaaaa`,
            refData:
              type === "commit"
                ? { sha: "a".repeat(40), branch: "b1", message: "work" }
                : { path: "evidence.txt" },
            createdAt: sql`${createdAt}::timestamptz`,
          });

          const accept = acceptResultAttempt(db, {
            taskId: scaffold.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
            actor: { kind: "user", id: scaffold.userId },
            decision: "accept",
            commandId: "accept-microsecond-result",
          });
          if (accepted) {
            await expect(accept).resolves.toBeDefined();
            const [result] = await db
              .select({ state: taskResults.state })
              .from(taskResults)
              .where(eq(taskResults.id, submitted.resultId));
            expect(result?.state).toBe("accepted");
          } else {
            // A commit meets the snapshot check first; any other artifact reaches the frozen-input gate.
            await expect(accept).rejects.toThrow(
              type === "commit"
                ? /task work appeared after the Result snapshot/i
                : /Result inputs changed since submission.*newer artifact/i,
            );
          }
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("arms a human-save intent without invalidating in its transaction, gates acceptance, then drains once", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 28_700,
          taskSlug: "human-save-invalidation-intent",
        });
        await updateTaskPolicy(db, scaffold.taskId, {
          deliveryCode: "not_required",
        });
        const actor = { projectId: scaffold.projectId, userId: scaffold.userId };
        const document = await createDocumentAsHuman(db, actor, {
          placement: "task",
          taskId: scaffold.taskId,
          title: "Frozen document",
          kind: "general",
          body: "Revision one.",
          rationale: "Create the frozen source.",
        });
        const submitted = await commitResultSubmission(db, {
          taskId: scaffold.taskId,
          projectId: scaffold.projectId,
          coordinatorAgentId: scaffold.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId: "human-save-intent-result",
            summary: "Freeze the first document revision.",
            include: [document.resultRef],
          },
          repository: null,
        });

        await db.transaction(async (tx) => {
          // eslint-disable-next-line @typescript-eslint/no-restricted-types -- the nested savepoint intentionally receives the outer transaction handle.
          await saveDocumentAsHuman(tx as unknown as AppDb, actor, {
            documentId: document.id,
            version: document.version,
            title: document.title,
            kind: document.kind,
            body: "Revision two.",
            rationale: "Advance the frozen document.",
          });
          expect(
            (
              await tx
                .select({ state: resultAttempts.state })
                .from(resultAttempts)
                .where(eq(resultAttempts.id, submitted.attemptId))
            )[0]?.state,
          ).toBe("submitted");
          expect(
            await tx
              .select()
              .from(resultInputInvalidationIntents)
              .where(eq(resultInputInvalidationIntents.documentId, document.id)),
          ).toHaveLength(1);
        });

        await expect(
          acceptResultAttempt(db, {
            taskId: scaffold.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
            actor: { kind: "user", id: scaffold.userId },
            decision: "accept",
            commandId: "accept-stale-human-save-result",
          }),
        ).rejects.toThrow(/Result inputs changed since submission.*document has a newer revision/i);
        await expect(
          maybeAutoAcceptResultAttempt(db, {
            taskId: scaffold.taskId,
            attemptId: submitted.attemptId,
            ingress: "scheduler",
          }),
        ).resolves.toBeUndefined();

        await expect(drainResultInputInvalidationIntents(db)).resolves.toEqual({
          claimed: 1,
          consumed: 1,
          deferred: 0,
          failed: 0,
        });
        expect(
          (
            await db
              .select({ state: resultAttempts.state })
              .from(resultAttempts)
              .where(eq(resultAttempts.id, submitted.attemptId))
          )[0]?.state,
        ).toBe("invalidated");
        await expect(drainResultInputInvalidationIntents(db)).resolves.toEqual({
          claimed: 0,
          consumed: 0,
          deferred: 0,
          failed: 0,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("drains one ordered batch and leaves the rest available for the next pass", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 28_701,
          taskSlug: "bounded-intent-drain",
        });
        const base = new Date("2026-09-29T00:00:00Z");
        await db.insert(resultInputInvalidationIntents).values(
          Array.from({ length: 55 }, (_, index) => ({
            id: `rii_order_${String(index).padStart(2, "0")}`,
            projectId: scaffold.projectId,
            taskId: scaffold.taskId,
            source: "action_receipt" as const,
            receiptId: `receipt-order-${String(index)}`,
            dedupeKey: `action-receipt:receipt-order-${String(index)}`,
            availableAt: new Date(base.getTime() + index),
          })),
        );

        await expect(drainResultInputInvalidationIntents(db)).resolves.toEqual({
          claimed: 50,
          consumed: 50,
          deferred: 0,
          failed: 0,
        });
        const rows = await db
          .select({
            id: resultInputInvalidationIntents.id,
            consumedAt: resultInputInvalidationIntents.consumedAt,
          })
          .from(resultInputInvalidationIntents)
          .orderBy(asc(resultInputInvalidationIntents.id));
        expect(rows.slice(0, 50).every((row) => row.consumedAt !== null)).toBe(true);
        expect(rows.slice(50).every((row) => row.consumedAt === null)).toBe(true);
        await expect(drainResultInputInvalidationIntents(db)).resolves.toEqual({
          claimed: 5,
          consumed: 5,
          deferred: 0,
          failed: 0,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("deduplicates replayed clears and skips a pointer that is already null", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 28_702,
          taskSlug: "observation-clear-intent",
        });
        const document = await createDocumentAsHuman(
          db,
          { projectId: scaffold.projectId, userId: scaffold.userId },
          {
            placement: "library",
            title: "Clear intent document",
            kind: "general",
            rationale: "Provide a valid intent owner.",
          },
        );
        const first = await db.transaction((tx) =>
          armObservationInvalidationIntent(tx, {
            projectId: scaffold.projectId,
            documentId: document.id,
            bindingId: "binding-clear-fixture",
            change: { kind: "clear", clearedObservationId: "observation-clear-fixture" },
          }),
        );
        const replay = await db.transaction((tx) =>
          armObservationInvalidationIntent(tx, {
            projectId: scaffold.projectId,
            documentId: document.id,
            bindingId: "binding-clear-fixture",
            change: { kind: "clear", clearedObservationId: "observation-clear-fixture" },
          }),
        );
        const alreadyNull = await db.transaction((tx) =>
          armObservationInvalidationIntent(tx, {
            projectId: scaffold.projectId,
            documentId: document.id,
            bindingId: "binding-clear-fixture",
            change: { kind: "clear", clearedObservationId: null },
          }),
        );

        expect(first).toMatch(/^rii_/);
        expect(replay).toBeNull();
        expect(alreadyNull).toBeNull();
        expect(
          await db
            .select()
            .from(resultInputInvalidationIntents)
            .where(isNull(resultInputInvalidationIntents.consumedAt)),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("deduplicates a partially replayed revision intent", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          withWorker: false,
          taskNumber: 28_703,
          taskSlug: "revision-intent-replay",
        });
        const document = await createDocumentAsHuman(
          db,
          { projectId: scaffold.projectId, userId: scaffold.userId },
          {
            placement: "library",
            title: "Replay intent document",
            kind: "general",
            rationale: "Provide a valid replay owner.",
          },
        );
        const input = {
          source: "document_revision" as const,
          projectId: scaffold.projectId,
          documentId: document.id,
          revisionId: document.revision.id,
        };
        const first = await db.transaction((tx) => armResultInputInvalidationIntent(tx, input));
        const replay = await db.transaction((tx) => armResultInputInvalidationIntent(tx, input));
        expect(first).toMatch(/^rii_/);
        expect(replay).toBeNull();
        expect(await db.select().from(resultInputInvalidationIntents)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
