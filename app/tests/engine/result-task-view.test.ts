import * as channelLifecycle from "@/server/integrations/outbound/lifecycle";
import { randomUUID } from "node:crypto";
import { closeConversationAsMember } from "@/server/engine/conversation-close";
import { actionCredentials } from "../helpers/action-envelope";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { prepareResultDocumentPublicationChoices } from "@/server/engine/results/document-publication";
import { updateTaskPolicy } from "../helpers/fixtures";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  tasks,
  events,
  taskEffects,
  resultAttempts,
  resultReviews,
  taskResults,
  taskStates,
  projectLoops,
  projectLoopRevisions,
  taskSubscriptions,
  taskChannels,
  resultValidationLinks,
  validations,
} from "@/server/db/schema";
import {
  createDocumentProposal,
  documentProposalMutationCommand,
} from "@/server/engine/document-proposals";
import {
  acceptResultAttempt,
  ACCEPT_AND_CLOSE_CHECKPOINT_ONLY_MESSAGE,
} from "@/server/engine/results/review";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { loadTaskResultViews } from "@/server/engine/results/task-view";
import { acceptResultAsMember } from "@/server/engine/results/member-decision";
import { loadAcceptedExternalResults } from "@/server/engine/results/external-view";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, createValidatorTopology, scaffoldTask } from "../helpers/fixtures";
import { seedAcceptedResult, seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import { must } from "../helpers/assert";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";

describe("task Result UI projection", () => {
  it.each([
    ["conversation", "optional", false],
    ["conversation", "required", true],
    ["standard", "optional", true],
  ] as const)(
    "accepts %s/%s Results with independent closure=%s",
    async (retention, resultRequirement, closes) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
        const slack = await seedSlackIntegration(db, seeded);
        await bindTaskToSlackConversation(db, seeded, slack.binding);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
        if (!task) throw new Error("Task policy missing");
        await updateTaskPolicy(db, seeded.taskId, {
          executionPolicy: {
            ...task.executionPolicy,
            retention,
            resultRequirement,
            deliveryCode: "not_required",
          },
        });
        let proposalSequence = 0;
        const submit = async (commandId: string) => {
          const session = buildMcpSession(seeded, "coordinator", {
            taskDeliveryCode: "not_required",
            isSlackTask: true,
          });
          const proposal = await createDocumentProposal(
            db,
            session,
            {
              title: `Conversation checkpoint ${String(++proposalSequence)}`,
              kind: "general",
              body: "Verified durable checkpoint.",
              rationale: "Record the verified checkpoint.",
            },
            documentProposalMutationCommand(session, "create_document", proposalSequence),
          );
          return commitResultSubmission(db, {
            taskId: seeded.taskId,
            projectId: seeded.projectId,
            coordinatorAgentId: seeded.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 1,
            request: {
              commandId,
              summary: `Verified optional conversation checkpoint ${String(proposalSequence)}`,
              include: [proposal.result_ref],
            },
            repository: null,
          });
        };
        const submitted = await submit("conversation-retention-submit");
        // An interactive task's Result waits for the member in every retention.
        expect(submitted).toMatchObject({ review: "awaiting_review" });
        const input = {
          taskId: seeded.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actor: { kind: "user" as const, id: seeded.userId },
          decision: "accept" as const,
          commandId: "conversation-retention-accept",
        };
        await acceptResultAttempt(db, input);
        const state = async () =>
          (await db.select().from(taskStates).where(eq(taskStates.taskId, seeded.taskId)))[0];
        expect(await state()).toMatchObject({
          phase: closes ? "closed" : "execute",
          cycle: 1,
          outcome: closes ? "success" : null,
        });
        // Open or closed, the accepted attempt is named, so its card reads green.
        expect((await loadTaskResultViews(db, seeded.taskId)).acceptedAttemptIds).toEqual([
          submitted.attemptId,
        ]);
        if (closes) {
          expect(
            (await loadTaskResultViews(db, seeded.taskId)).winningAcceptedResult?.attempts[0]
              ?.state,
          ).toBe("accepted");
        } else {
          expect((await loadTaskResultViews(db, seeded.taskId)).winningAcceptedResult).toBeNull();
          expect(
            (
              await db
                .select()
                .from(resultAttempts)
                .where(eq(resultAttempts.id, submitted.attemptId))
            )[0]?.state,
          ).toBe("accepted");
        }
        const beforeReplay = await state();
        const beforeEffects = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, seeded.taskId));
        await acceptResultAttempt(db, input);
        expect(await state()).toEqual(beforeReplay);
        expect(
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, seeded.taskId)),
        ).toEqual(beforeEffects);
        if (!closes) {
          // Subscription rows are live prerequisites; the canonical close must own their settlement.
          const loopId = randomUUID(),
            revisionId = randomUUID();
          await db.insert(projectLoops).values({
            id: loopId,
            accountId: seeded.accountId,
            projectId: seeded.projectId,
            name: "Conversation continuation",
            action: "follow_up",
            createdBy: seeded.userId,
          });
          await db.insert(projectLoopRevisions).values({
            id: revisionId,
            loopId,
            projectId: seeded.projectId,
            revisionNumber: 1,
            action: "follow_up",
            createdBy: seeded.userId,
            config: {
              action: "follow_up",
              trigger: {
                provider: "slack",
                connectionKey: slack.binding.accountIntegrationId,
                eventTypes: ["slack.thread_reply"],
                conditions: [],
                filter: null,
                payloadSchemas: {},
              },
              ownerResolver: "thread",
              messages: { "slack.thread_reply": "{event.text}" },
              channelReplies: "{event.text}",
              attachAsChannel: false,
              afterClose: { mode: "reopen", ttlDays: 7 },
            },
          });
          const [source] = await db
            .select()
            .from(taskChannels)
            .where(eq(taskChannels.taskId, seeded.taskId));
          if (!source) throw new Error("Source task channel missing");
          for (const purpose of ["dedupe", "continuation"] as const)
            await db.insert(taskSubscriptions).values({
              accountId: seeded.accountId,
              projectId: seeded.projectId,
              taskId: seeded.taskId,
              loopId,
              loopRevisionId: revisionId,
              purpose,
              followupRow: "replies",
              channelId: source.id,
              keyScope: `conversation-${purpose}`,
              key: seeded.taskId,
              acceptance: { eventTypes: ["slack.thread_reply"] },
            });
          const lifecycle = await db.select().from(events).where(eq(events.taskId, seeded.taskId));
          expect(lifecycle.some((row) => row.eventType === "TaskCompleted")).toBe(false);
          expect(lifecycle.filter((row) => row.eventType === "TaskResumed")).toHaveLength(1);
          expect(
            beforeEffects.some(
              (row) => row.effectKind === "runtime_stop" || row.effectKind === "worktree_cleanup",
            ),
          ).toBe(false);
          const next = await submit("conversation-retention-next");
          expect(next.resultId).not.toBe(submitted.resultId);
          await acceptResultAttempt(db, {
            ...input,
            resultId: next.resultId,
            attemptId: next.attemptId,
            commandId: "conversation-retention-next-accept",
          });
          expect(await state()).toMatchObject({ phase: "execute", cycle: 1, outcome: null });
          expect(
            (await db.select().from(resultAttempts).where(eq(resultAttempts.id, next.attemptId)))[0]
              ?.state,
          ).toBe("accepted");
          expect((await loadTaskResultViews(db, seeded.taskId)).winningAcceptedResult).toBeNull();
          expect((await loadTaskResultViews(db, seeded.taskId)).acceptedAttemptIds).toEqual([
            next.attemptId,
            submitted.attemptId,
          ]);
          expect(
            (
              await db
                .select()
                .from(taskSubscriptions)
                .where(eq(taskSubscriptions.taskId, seeded.taskId))
            ).every((claim) => claim.status === "open" && claim.closedAt === null),
          ).toBe(true);
          // Timestamp order is not acceptance authority; the lifecycle predecessor chain is.
          await db
            .update(taskResults)
            .set({ createdAt: new Date("2099-01-01"), acceptedAt: new Date("2099-01-01") })
            .where(eq(taskResults.id, submitted.resultId));
          await db
            .update(taskResults)
            .set({ createdAt: new Date("2000-01-01"), acceptedAt: new Date("2000-01-01") })
            .where(eq(taskResults.id, next.resultId));
          const reviews = await db
            .select()
            .from(resultReviews)
            .where(eq(resultReviews.taskId, seeded.taskId));
          const firstAction = reviews.find(
            (row) => row.attemptId === submitted.attemptId,
          )?.actionEventId;
          const secondAction = reviews.find(
            (row) => row.attemptId === next.attemptId,
          )?.actionEventId;
          if (!firstAction || !secondAction)
            throw new Error("Exact accepting lifecycle facts missing");
          await db
            .update(events)
            .set({ createdAt: new Date("2099-01-01") })
            .where(eq(events.id, firstAction));
          await db
            .update(events)
            .set({ createdAt: new Date("2000-01-01") })
            .where(eq(events.id, secondAction));
          const closeNotice = vi.spyOn(channelLifecycle, "armChannelTerminalResult");
          try {
            await closeConversationAsMember(db, {
              projectId: seeded.projectId,
              taskId: seeded.taskId,
              userId: seeded.userId,
              ...(await actionCredentials(
                db,
                seeded.taskId,
                "close_conversation",
                "conversation-checkpoints-close",
              )),
            });
            expect(closeNotice).toHaveBeenLastCalledWith(
              expect.anything(),
              expect.objectContaining({ id: seeded.taskId }),
              expect.any(String),
              { status: "completed", summary: "Verified optional conversation checkpoint 2" },
              { hasResult: true, attemptId: next.attemptId },
            );
          } finally {
            closeNotice.mockRestore();
          }
          expect(
            (await loadTaskResultViews(db, seeded.taskId)).winningAcceptedResult?.attempts[0]?.id,
          ).toBe(next.attemptId);
          const closedState = await state();
          const claims = await db
            .select()
            .from(taskSubscriptions)
            .where(eq(taskSubscriptions.taskId, seeded.taskId));
          expect(claims).toHaveLength(2);
          for (const claim of claims) {
            expect(claim).toMatchObject({
              closureReason: "success",
              closedAt: closedState?.finishedAt,
              closedEventId: closedState?.lastLifecycleEventId,
              status: claim.purpose === "continuation" ? "reopenable" : "closed",
            });
            if (claim.purpose === "continuation")
              expect((claim.expiresAt?.getTime() ?? 0) - (claim.closedAt?.getTime() ?? 0)).toBe(
                7 * 86400000,
              );
            else expect(claim.expiresAt).toBeNull();
          }
          expect(
            (await db.select().from(taskResults).where(eq(taskResults.taskId, seeded.taskId))).map(
              (row) => row.state,
            ),
          ).toEqual(["accepted", "accepted"]);
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  describe("Accept and close", () => {
    async function seedCheckpointTask(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      retention: "conversation" | "standard",
    ) {
      const seeded = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const slack = await seedSlackIntegration(db, seeded);
      await bindTaskToSlackConversation(db, seeded, slack.binding);
      const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
      if (!task) throw new Error("Task policy missing");
      await updateTaskPolicy(db, seeded.taskId, {
        executionPolicy: {
          ...task.executionPolicy,
          retention,
          resultRequirement: "optional",
          deliveryCode: "not_required",
        },
      });
      let sequence = 0;
      const submit = async (commandId: string) => {
        const session = buildMcpSession(seeded, "coordinator", {
          taskDeliveryCode: "not_required",
          isSlackTask: true,
        });
        const proposal = await createDocumentProposal(
          db,
          session,
          {
            title: `Checkpoint ${String(++sequence)}`,
            kind: "general",
            body: "Verified durable checkpoint.",
            rationale: "Record the verified checkpoint.",
          },
          documentProposalMutationCommand(session, "create_document", sequence),
        );
        return commitResultSubmission(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          coordinatorAgentId: seeded.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: {
            commandId,
            summary: `Checkpoint ${String(sequence)}`,
            include: [proposal.result_ref],
          },
          repository: null,
        });
      };
      const state = async () =>
        (await db.select().from(taskStates).where(eq(taskStates.taskId, seeded.taskId)))[0];
      return { seeded, submit, state };
    }

    it("closes a conversation checkpoint on the Result it accepts, after earlier checkpoints", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded, submit, state } = await seedCheckpointTask(db, "conversation");
        const first = await submit("accept-close-first");
        const actor = { kind: "user" as const, id: seeded.userId };
        await acceptResultAttempt(db, {
          taskId: seeded.taskId,
          resultId: first.resultId,
          attemptId: first.attemptId,
          actor,
          decision: "accept",
          commandId: "accept-close-first-accept",
        });
        expect(await state()).toMatchObject({ phase: "execute", outcome: null });
        const next = await submit("accept-close-next");
        const input = {
          taskId: seeded.taskId,
          resultId: next.resultId,
          attemptId: next.attemptId,
          actor,
          decision: "accept" as const,
          commandId: "accept-close-next-accept",
          closeTask: true as const,
        };
        const closeNotice = vi.spyOn(channelLifecycle, "armChannelTerminalResult");
        try {
          await acceptResultAttempt(db, input);
          // The terminal hooks already read the accepted Result and its bound
          // review: the Result channel's snapshot is this attempt.
          expect(closeNotice).toHaveBeenLastCalledWith(
            expect.anything(),
            expect.objectContaining({ id: seeded.taskId }),
            expect.any(String),
            { status: "completed", summary: "Checkpoint 2" },
            { hasResult: true, attemptId: next.attemptId },
          );
        } finally {
          closeNotice.mockRestore();
        }
        const closed = await state();
        expect(closed).toMatchObject({ phase: "closed", outcome: "success" });
        const views = await loadTaskResultViews(db, seeded.taskId);
        expect(views.winningAcceptedResult?.id).toBe(next.resultId);
        expect(views.acceptedAttemptIds).toEqual([next.attemptId, first.attemptId]);
        const completed = (
          await db.select().from(events).where(eq(events.taskId, seeded.taskId))
        ).filter((row) => row.eventType === "TaskCompleted");
        expect(completed).toHaveLength(1);
        expect(completed[0]?.payload).toMatchObject({
          closingResult: { resultId: next.resultId, attemptId: next.attemptId },
        });
        // A replay of the same command changes nothing.
        await acceptResultAttempt(db, input);
        expect(await state()).toEqual(closed);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("replays a member's Accept and close through the member helper", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded, submit, state } = await seedCheckpointTask(db, "conversation");
        const submitted = await submit("member-accept-close");
        const { action } = await actionCredentials(db, seeded.taskId, "accept_deliverable");
        const input = {
          taskId: seeded.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actorUserId: seeded.userId,
          commandId: "member-accept-close-command",
          action,
          closeTask: true as const,
        };
        await acceptResultAsMember(db, input);
        const closed = await state();
        expect(closed).toMatchObject({ phase: "closed", outcome: "success" });
        // A repeat after a lost response replays the committed decision.
        await expect(acceptResultAsMember(db, input)).resolves.toMatchObject({ replayed: true });
        expect(await state()).toEqual(closed);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses outside a conversation checkpoint and leaves the Result open", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { seeded, submit, state } = await seedCheckpointTask(db, "standard");
        const submitted = await submit("accept-close-standard");
        await expect(
          acceptResultAttempt(db, {
            taskId: seeded.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
            actor: { kind: "user", id: seeded.userId },
            decision: "accept",
            commandId: "accept-close-standard-accept",
            closeTask: true,
          }),
        ).rejects.toThrow(ACCEPT_AND_CLOSE_CHECKPOINT_ONLY_MESSAGE);
        expect(await state()).toMatchObject({ phase: "assess" });
        expect(
          (await db.select().from(taskResults).where(eq(taskResults.id, submitted.resultId)))[0]
            ?.state,
        ).toBe("open");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  it("renders a successful task with no provable Result authority", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2289,
        taskSlug: "result-view-absent",
        taskStatus: "completed",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });

      await expect(loadTaskResultViews(db, seeded.taskId)).resolves.toMatchObject({
        currentResult: null,
        winningAcceptedResult: null,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the winning accepted Result beside a new follow-up Result", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2290,
        taskSlug: "result-view-followup",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const accepted = await commitResultSubmission(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        coordinatorAgentId: seeded.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "accepted-submit",
          summary: "Accepted immutable summary",
          include: [],
        },
        repository: null,
      });
      const acceptedResultId = accepted.resultId;
      const acceptedAttemptId = accepted.attemptId;
      expect(accepted).toMatchObject({
        resultRef: `unc://${seeded.projectSlug}/result/1`,
        attemptRef: `unc://${seeded.projectSlug}/result/1-1`,
      });
      expect(JSON.parse(JSON.stringify(accepted))).not.toHaveProperty("resultId");
      expect(JSON.parse(JSON.stringify(accepted))).not.toHaveProperty("attemptId");
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, seeded.taskId));
      if (!state) throw new Error("missing task state");
      await acceptResultAttempt(db, {
        taskId: seeded.taskId,
        resultId: acceptedResultId,
        attemptId: acceptedAttemptId,
        actor: { kind: "user", id: seeded.userId },
        decision: "accept",
        commandId: "accepted-review",
        expectedRevision: state.lifecycleVersion,
        expectedCycle: state.cycle,
      });

      const resultId = ulid();
      const attemptId = ulid();
      await db.insert(taskResults).values({
        id: resultId,
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        cycle: 2,
        number: 2,
      });
      await db.insert(resultAttempts).values({
        id: attemptId,
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId,
        cycle: 2,
        attemptNumber: 1,
        coordinatorAgentId: seeded.coordinator.id,
        commandId: "followup-submit",
        summary: "Current follow-up summary",
        requestHash: "a".repeat(64),
        validationRequired: false,
      });
      await db
        .update(taskResults)
        .set({ currentAttemptId: attemptId })
        .where(eq(taskResults.id, resultId));

      const view = await loadTaskResultViews(db, seeded.taskId, { userId: seeded.userId });
      expect(view.currentResult?.attempts[0]?.summary).toBe("Current follow-up summary");
      expect(view.winningAcceptedResult?.attempts[0]?.summary).toBe("Accepted immutable summary");
      expect(view.currentResult?.id).not.toBe(view.winningAcceptedResult?.id);
      expect(view.currentResult).toMatchObject({
        id: resultId,
        ref: `unc://${seeded.projectSlug}/result/2`,
        currentAttemptId: attemptId,
        currentAttemptRef: `unc://${seeded.projectSlug}/result/2-1`,
        canMemberAcceptAndPublish: false,
      });
      // A plain accept on a non-Slack task asked for no Canvas publish.
      expect(view.winningAcceptedResult?.canMemberAcceptAndPublish).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { status: "queued" as const, required: false, shown: "pending" },
    { status: "queued" as const, required: true, shown: "pending" },
    { status: "running" as const, required: false, shown: "running" },
    { status: "completed" as const, required: false, shown: "not_required" },
  ])(
    "projects a linked $status pass as $shown when validationRequired is $required",
    async ({ status, required, shown }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, { taskStatus: "running" });
        const { validators } = await createValidatorTopology(db, scaffold, { count: 1 });
        const validator = validators[0];
        if (!validator) throw new Error("validator fixture missing");
        const result = await seedSubmittedResultV2(db, scaffold.taskId);
        await db
          .update(resultAttempts)
          .set({ validationRequired: required })
          .where(eq(resultAttempts.id, result.attemptId));
        const round = await seedValidationRound(db, scaffold, {
          target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
          status: status === "completed" ? "settled" : "running",
          passes: [
            {
              kind: "result",
              status,
              validatorAgentId: validator.agent.id,
              requestedRoleId: validator.roleId,
              requestedRoleSlug: validator.roleName,
              purpose: "fresh",
              isReverification: false,
              requesterKind: "user",
              requesterUserId: scaffold.userId,
            },
          ],
        });
        const validationId = round.passes[0]?.id;
        if (!validationId) throw new Error("validation pass fixture missing");
        await db.insert(resultValidationLinks).values({
          id: ulid(),
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
          validationId,
          validationTaskId: scaffold.taskId,
        });

        const view = await loadTaskResultViews(db, scaffold.taskId, { userId: scaffold.userId });
        expect(view.currentResult?.attempts[0]?.validation).toMatchObject({
          id: validationId,
          required,
          status: shown,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("projects an earlier running pass over a newer completed one on the same attempt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      const { validators } = await createValidatorTopology(db, scaffold, { count: 2 });
      const result = await seedSubmittedResultV2(db, scaffold.taskId);
      await db
        .update(resultAttempts)
        .set({ validationRequired: false })
        .where(eq(resultAttempts.id, result.attemptId));
      const round = await seedValidationRound(db, scaffold, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        status: "running",
        passes: (["running", "completed"] as const).map((status, index) => {
          const validator = must(validators[index], "validator fixture");
          return {
            kind: "result" as const,
            status,
            validatorAgentId: validator.agent.id,
            requestedRoleId: validator.roleId,
            requestedRoleSlug: validator.roleName,
            purpose: "fresh" as const,
            isReverification: false,
            requesterKind: "user" as const,
            requesterUserId: scaffold.userId,
          };
        }),
      });
      const [running, completed] = round.passes.map((pass) => pass.id);
      // The completed pass joined later: its link is the newer one.
      for (const [validationId, createdAt] of [
        [must(running, "running pass"), new Date(Date.now() - 60_000)],
        [must(completed, "completed pass"), new Date()],
      ] as const) {
        await db.update(validations).set({ createdAt }).where(eq(validations.id, validationId));
        await db.insert(resultValidationLinks).values({
          id: ulid(),
          projectId: scaffold.projectId,
          taskId: scaffold.taskId,
          resultId: result.resultId,
          attemptId: result.attemptId,
          validationId,
          validationTaskId: scaffold.taskId,
        });
      }

      const view = await loadTaskResultViews(db, scaffold.taskId, { userId: scaffold.userId });
      expect(view.currentResult?.attempts[0]?.validation).toMatchObject({
        id: running,
        required: false,
        status: "running",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("fails closed when two accepted Results claim the terminal lifecycle event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 2291,
        taskSlug: "result-view-ambiguous",
        coordinatorState: "working",
      });
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const accepted = await commitResultSubmission(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        coordinatorAgentId: seeded.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: "ambiguous-winner-submit",
          summary: "Real winner",
          include: [],
        },
        repository: null,
      });
      const acceptedResultId = accepted.resultId;
      const acceptedAttemptId = accepted.attemptId;
      const [assessment] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, seeded.taskId));
      if (!assessment) throw new Error("ambiguous Result assessment is missing");
      await acceptResultAttempt(db, {
        taskId: seeded.taskId,
        resultId: acceptedResultId,
        attemptId: acceptedAttemptId,
        actor: { kind: "user", id: seeded.userId },
        decision: "accept",
        commandId: "ambiguous-winner-review",
        expectedRevision: assessment.lifecycleVersion,
        expectedCycle: assessment.cycle,
      });
      const [closed] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, seeded.taskId));
      if (!closed?.lastLifecycleEventId) {
        throw new Error("ambiguous Result terminal lifecycle event is missing");
      }
      const competing = await seedAcceptedResult(db, seeded.taskId, "Competing history", {
        acceptingReview: false,
      });
      await db.insert(resultReviews).values({
        id: ulid(),
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        resultId: competing.resultId,
        attemptId: competing.attemptId,
        decision: "accept",
        ingress: "projection_repair",
        actionEventId: closed.lastLifecycleEventId,
        commandId: "competing-terminal-review",
        requestHash: "b".repeat(64),
        actionRevision: 1,
      });

      await expect(loadAcceptedExternalResults(db, [seeded.taskId])).rejects.toThrow(
        /ambiguous winning Result authority/i,
      );
      await expect(loadTaskResultViews(db, seeded.taskId)).rejects.toThrow(
        /ambiguous winning Result authority/i,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  describe("Accept and publish", () => {
    afterEach(() => {
      setSlackRoutingClientFactory();
      vi.unstubAllEnvs();
    });

    async function submittedProposal(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      taskNumber: number,
      slack: boolean,
    ) {
      vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
      setSlackRoutingClientFactory(() => createFakeSlackClient());
      const seeded = await scaffoldTask(db, {
        withWorker: false,
        taskNumber,
        taskSlug: `result-view-publish-${String(taskNumber)}`,
        coordinatorState: "working",
      });
      if (slack) {
        const integration = await seedSlackIntegration(db, seeded);
        await bindTaskToSlackConversation(db, seeded, integration.binding, {
          channel: `CVIEW${String(taskNumber)}`,
          ts: "1700000000.000001",
        });
      }
      await updateTaskPolicy(db, seeded.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
        validationEffort: "off",
      });
      const session = buildMcpSession(seeded, "coordinator", {
        isSlackTask: slack,
        taskDeliveryCode: "not_required",
      });
      const proposal = await createDocumentProposal(
        db,
        session,
        {
          title: "View runbook",
          kind: "general",
          body: "## Runbook\n\nSteps.",
          rationale: "Propose the runbook.",
        },
        documentProposalMutationCommand(session, "create_document", 1),
      );
      const submitted = await commitResultSubmission(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        coordinatorAgentId: seeded.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: {
          commandId: `view-publish-${String(taskNumber)}`,
          summary: "Submit the runbook.",
          include: [proposal.result_ref],
        },
        repository: null,
      });
      return { seeded, submitted };
    }

    it.each([
      ["a Slack task", true, true],
      ["a non-Slack task", false, false],
    ] as const)(
      "offers Accept and publish on a proposal Result of %s: %s",
      async (_label, slack, expected) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { seeded } = await submittedProposal(db, slack ? 2301 : 2302, slack);
          const view = await loadTaskResultViews(db, seeded.taskId, { userId: seeded.userId });
          expect(view.currentResult).toMatchObject({
            canMemberAccept: true,
            canMemberAcceptAndPublish: expected,
          });
          expect(view.currentResult?.attempts[0]?.items.map((item) => item.publishStatus)).toEqual([
            null,
          ]);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it.each([
      [true, "publishing"],
      [false, null],
    ] as const)(
      "shows the item publish status after an accept with publication selected=%s: %s",
      async (publishToCanvas, expected) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const { seeded, submitted } = await submittedProposal(
            db,
            publishToCanvas ? 2303 : 2304,
            true,
          );
          const choices = publishToCanvas
            ? await prepareResultDocumentPublicationChoices(db, "slack", {
                taskId: seeded.taskId,
                resultId: submitted.resultId,
                attemptId: submitted.attemptId,
                authenticatedSurface: { kind: "web", actorUserId: seeded.userId },
                requestNonce: "view-publish-accept",
              })
            : [];
          if (publishToCanvas) expect(choices).toHaveLength(1);
          await acceptResultAttempt(db, {
            taskId: seeded.taskId,
            resultId: submitted.resultId,
            attemptId: submitted.attemptId,
            actor: { kind: "user", id: seeded.userId },
            decision: "accept",
            commandId: `view-publish-accept-${String(publishToCanvas)}`,
            ...(publishToCanvas ? { documentPublication: choices[0]?.documentPublication } : {}),
          });
          const view = await loadTaskResultViews(db, seeded.taskId, { userId: seeded.userId });
          expect(
            view.winningAcceptedResult?.attempts[0]?.items.map((item) => item.publishStatus),
          ).toEqual([expected]);
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );
  });
});
