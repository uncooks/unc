import { loadResultCardProjectionView } from "@/server/integrations/slack/result-card-projections";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { seedSlackIntegration, seedSlackTaskChannel } from "../helpers/slack";
import { updateTaskPolicy } from "../helpers/fixtures";
import { seedPendingDecisionFinding, seedValidationRound } from "../helpers/validation-v2-schema";
import { dispatchValidationCancellationNotices } from "@/server/engine/validation-cancellation-notice";
import {
  appendAndProjectTaskLifecycle,
  loadTaskLifecycleReplay,
} from "@/server/lifecycle/projector";
import { readLifecycleOwnerIds } from "@/server/engine/task-owner-state";
import { commitResultSubmission } from "@/server/engine/results/submission";
import { resolveTaskState } from "@/server/task-state/resolve";
import { DORMANCY_PARK_STOP_REASON } from "@/server/engine/dormancy-wake";
import { mcpSubmitPlan, recordPlanApproval, releaseApprovedPlan } from "@/server/engine/plan";
import { notificationRow, raiseTestNotification } from "../helpers/notifications";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import { mcpAskUser } from "@/server/engine/todo-create";
import { mcpCreateTodo } from "@/server/engine/todos";
import { describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { requestTaskReplanning } from "@/server/engine/replanning";
import {
  formatParentReplanningRequest,
  formatReplanningRequest,
} from "@/server/engine/messages/replanning";
import { replanningInstructionsSchema } from "@/lib/lifecycle-events";
import { formatTaskRef } from "@/lib/unc-ref";
import {
  agents,
  events,
  plans,
  taskStates,
  pendingAgentInputs,
  todos,
  tasks,
  taskFollowupCycleOwners,
  taskDormantEpisodeOwners,
  resultAttempts,
  resultReviews,
  resultItems,
  memoryKinds,
  memoryStages,
  slackResultCardProjections,
  validationFindings,
  validationRounds,
} from "@/server/db/schema";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";

describe("user replanning", () => {
  it("rejects an unauthorized user or stale owner without writing an event", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "planning" });
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, { taskId: s.taskId, planId, content: "Plan" });
      await db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      const input = {
        taskId: s.taskId,
        projectId: s.projectId,
        planId,
        userId: s.userId,
        commandId: ulid(),
        instructions: "Revise",
      };
      await expect(requestTaskReplanning(db, { ...input, userId: "outsider" })).rejects.toThrow(
        "Project not found",
      );
      await expect(requestTaskReplanning(db, { ...input, planId: ulid() })).rejects.toThrow(
        "executing Plan changed",
      );
      expect(
        await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskReplanningRequested"))),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("grants the documents the instructions cite", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "planning", coordinatorState: "idle" });
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, { taskId: s.taskId, planId, content: "Plan" });
      await db.update(plans).set({ approvalStatus: "approved" }).where(eq(plans.id, planId));
      await db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      const cited = await citableDocument(db, s);
      await requestTaskReplanning(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        planId,
        userId: s.userId,
        commandId: ulid(),
        instructions: `Replan against ${cited.wire}.`,
      });
      expect(await attachedDocumentIds(db, s.taskId)).toEqual([cited.id]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("bounds instructions in UTF-8 bytes without trimming their content", () => {
    expect(replanningInstructionsSchema.safeParse(" ").success).toBe(false);
    expect(replanningInstructionsSchema.safeParse("é".repeat(3072)).success).toBe(true);
    expect(replanningInstructionsSchema.safeParse("é".repeat(3073)).success).toBe(false);
  });

  it("reports cancelled coordinator todos only when there were any", () => {
    expect(formatReplanningRequest("Revise", 0)).not.toContain("cancelled");
    expect(formatReplanningRequest("Revise", 3)).toContain(
      "3 open todos from the rejected plan were cancelled; create todos for the replacement plan.",
    );
  });

  it("reports cancelled questions independently of coordinator todos", () => {
    const message = formatReplanningRequest("Revise", 0, 2);
    expect(message).toContain("2 open user questions cancelled; ask new questions if needed.");
    expect(message).not.toContain("open todo");
  });

  it("names the workers stop command in user and parent replanning notices", () => {
    const guidance =
      "Consult colleagues and integrate useful existing work before stopping workers with `workers stop AGENT`.";
    expect(formatReplanningRequest("Revise", 0)).toContain(guidance);
    expect(formatParentReplanningRequest(formatTaskRef("acme", 7), 3, 0)).toContain(guidance);
  });

  it("asks a follow-up for its first Plan without rejecting historical work", () => {
    const message = formatReplanningRequest("Keep the edits", 1, 2, true);
    expect(message).toContain(
      "Return this follow-up to planning. Submit its first Plan in the current cycle.",
    );
    expect(message).toContain(
      "1 open todo from the follow-up was cancelled; create todos for the replacement plan.",
    );
    expect(message).toContain("2 open user questions cancelled; ask new questions if needed.");
    expect(message).not.toContain("rejected");
    expect(formatReplanningRequest("Keep the edits", 0, 0, true)).not.toContain("cancelled");
  });

  it("names the parent's question as the replanning reason", () => {
    const parentRef = formatTaskRef("acme", 7);
    const message = formatParentReplanningRequest(parentRef, 3, 2, 1);
    expect(message.startsWith("The current plan was rejected. A new plan is needed.")).toBe(true);
    expect(message).toContain(
      "2 open todos from the rejected plan were cancelled; create todos for the replacement plan.",
    );
    expect(message).toContain("1 open user questions cancelled; ask new questions if needed.");
    expect(message).toContain(
      `Parent task (${parentRef}) instructions:\nAnswer its question #3; it explains what the replacement Plan must change.`,
    );
    expect(message).not.toContain("User instructions");
    expect(formatParentReplanningRequest(parentRef, 3, 0, 0, true)).toContain(
      "Return this follow-up to planning. Submit its first Plan in the current cycle.",
    );
  });

  it.each([
    { coordinatorState: "idle", openQuestion: false },
    { coordinatorState: "idle", openQuestion: true },
    { coordinatorState: "unknown", openQuestion: false },
  ] as const)(
    "resolve-writer matrix: replanning, preserves work and wakes a $coordinatorState coordinator (open question: $openQuestion), with exact replay",
    async ({ coordinatorState, openQuestion }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState,
          withWorker: true,
        });
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          taskId: s.taskId,
          planId,
          content: "Original plan",
        });
        await db.update(plans).set({ approvalStatus: "approved" }).where(eq(plans.id, planId));
        await db
          .update(taskStates)
          .set({ phase: "execute", planGate: "none" })
          .where(eq(taskStates.taskId, s.taskId));
        const question = openQuestion
          ? await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
              user: "testuser",
              questions: [{ content: "Which approach?" }],
            })
          : null;
        const coordinatorSession = buildMcpSession(s, "coordinator");
        const step = await mcpCreateTodo(db, coordinatorSession, { content: "Old plan step" });
        const worker = s.worker;
        if (!worker) throw new Error("worker missing");
        const workerTodoId = ulid();
        const inboundAssignmentId = ulid();
        await db.insert(todos).values([
          {
            id: workerTodoId,
            taskId: s.taskId,
            seq: 101,
            kind: "todo",
            content: "Worker step",
            targetType: "agent",
            targetAgentId: worker.id,
            createdByAgentId: worker.id,
          },
          {
            id: inboundAssignmentId,
            taskId: s.taskId,
            seq: 102,
            kind: "assignment",
            content: "Address the review comment",
            targetType: "agent",
            targetAgentId: s.coordinator.id,
          },
        ]);
        const beforeAgents = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
        const input = {
          taskId: s.taskId,
          projectId: s.projectId,
          planId,
          userId: s.userId,
          commandId: ulid(),
          instructions: "Cover the missing edge case.",
        };
        const planCard = await raiseTestNotification(db, s, {
          category: "planApproval",
          subjectRef: `plan:${planId}`,
        });
        const result = await requestTaskReplanning(db, input);
        expect((await notificationRow(db, planCard.id)).state).toBe("resolved");
        const [cancelledStep] = await db.select().from(todos).where(eq(todos.id, step.todoId));
        expect(cancelledStep).toMatchObject({
          completed: true,
          resolution: "cancelled: The user requested a replacement Plan.",
        });
        expect(cancelledStep?.completedAt).toBeInstanceOf(Date);
        for (const id of [workerTodoId, inboundAssignmentId]) {
          const [kept] = await db.select().from(todos).where(eq(todos.id, id));
          expect(kept).toMatchObject({ completed: false, completedAt: null, resolution: null });
        }
        const replacementStep = await mcpCreateTodo(db, coordinatorSession, {
          content: "Replacement plan step",
        });
        expect(await requestTaskReplanning(db, input)).toEqual(result);
        const [keptReplacement] = await db
          .select()
          .from(todos)
          .where(eq(todos.id, replacementStep.todoId));
        expect(keptReplacement).toMatchObject({ completed: false, resolution: null });
        await expect(
          requestTaskReplanning(db, { ...input, instructions: "Different request" }),
        ).rejects.toThrow();
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        expect(state).toMatchObject({ phase: "plan", planGate: "authoring", cycle: 1 });
        const [plan] = await db.select().from(plans).where(eq(plans.id, planId));
        expect(plan).toMatchObject({
          approvalStatus: "rejected",
          isCurrent: true,
          content: "Original plan",
        });
        const facts = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "TaskReplanningRequested")));
        expect(facts).toHaveLength(1);
        const auditRows = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserRejectPlan")));
        expect(auditRows).toHaveLength(1);
        const audit = auditRows[0];
        if (!audit) throw new Error("audit missing");
        const wire = uiEventWireFromRowOrNull(audit);
        expect(wire).not.toBeNull();
        if (!wire) throw new Error("wire missing");
        expect(mapUiEventWireToTranscriptEvent(wire)).toMatchObject({
          kind: "user-act",
          variant: "plan-rejected",
          userId: s.userId,
          planId,
          feedback: input.instructions,
        });
        const pending = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        expect(
          pending.filter((row) => row.notificationId === `replanning:${result.eventId}`),
        ).toHaveLength(1);
        expect(pending[0]?.payload).toContain(input.instructions);
        expect(pending[0]?.payload).toContain(
          "1 open todo from the rejected plan was cancelled; create todos for the replacement plan.",
        );
        expect(pending[0]?.targetAgentId).toBe(s.coordinator.id);
        if (question) {
          const [open] = await db.select().from(todos).where(eq(todos.id, question.todoId));
          expect(open).toMatchObject({
            completed: true,
            resolution: "cancelled: The user requested a replacement Plan.",
          });
        }
        const afterAgents = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
        expect(afterAgents.filter((a) => a.id !== s.coordinator.id)).toEqual(
          beforeAgents.filter((a) => a.id !== s.coordinator.id),
        );
        expect(afterAgents.find((a) => a.id === s.coordinator.id)?.state).toBe(coordinatorState);
        await expect(requestTaskReplanning(db, { ...input, commandId: ulid() })).rejects.toThrow(
          "executing Plan changed",
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("review, dormant and follow-up replanning", () => {
  it.each([false, true])(
    "retires the exact review and closes questions (dormant=%s)",
    async (dormant) => {
      const { db, pglite } = await createTestDatabase();
      const originalPublicOrigin = process.env.UNC_PUBLIC_URL;
      process.env.UNC_PUBLIC_URL = "https://unc.example";
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "idle",
          withWorker: false,
          requirePlanApproval: true,
        });
        await updateTaskPolicy(db, s.taskId, {
          deliveryCode: "not_required",
          resultRequirement: "required",
        });
        const planId = ulid();
        await installExactCurrentPlanSnapshot(db, {
          taskId: s.taskId,
          planId,
          content: "Original",
        });
        await recordPlanApproval(db, { taskId: s.taskId, planId, userId: s.userId });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        const { binding } = await seedSlackIntegration(db, s);
        await seedSlackTaskChannel(db, s, {
          channel: "C_REPLAN",
          ts: "1700000000.000001",
          bindingId: binding.id,
        });
        const kindId = ulid();
        const stageId = ulid();
        await db
          .insert(memoryKinds)
          .values({ id: kindId, projectId: s.projectId, name: "entity", description: "Entities" });
        await db.insert(memoryStages).values({
          id: stageId,
          projectId: s.projectId,
          ownerTaskId: s.taskId,
          cycle: 1,
          seq: 1,
          op: "create",
          baseKind: "none",
          description: "Replanning knowledge",
          content: "Preserved fact",
          kindId,
        });
        const cited = await citableDocument(db, s);
        await grantDocumentAttachmentAsHuman(
          db,
          { projectId: s.projectId, userId: s.userId },
          {
            taskId: s.taskId,
            documentId: cited.id,
            revisionId: cited.revision.id,
            role: "dependency",
            agentAccess: "edit",
          },
        );
        const submitted = await commitResultSubmission(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          coordinatorAgentId: s.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: { commandId: ulid(), summary: "Frozen evidence", include: [cited.resultRef] },
          repository: null,
        });
        const frozenItems = await db
          .select()
          .from(resultItems)
          .where(eq(resultItems.attemptId, submitted.attemptId));
        expect(frozenItems).toHaveLength(1);
        const [cardBefore] = await db
          .select()
          .from(slackResultCardProjections)
          .where(eq(slackResultCardProjections.attemptId, submitted.attemptId));
        expect(cardBefore).toBeDefined();
        if (dormant) {
          const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
          const park = await db.transaction((tx) =>
            appendAndProjectTaskLifecycle(tx, {
              taskId: s.taskId,
              dedupeKey: ulid(),
              previousLifecycleEventId: state?.lastLifecycleEventId ?? null,
              source: "system",
              payload: { type: "TaskBecameDormant", cycle: 1, phase: "assess" },
              lockOwners: (tx) => readLifecycleOwnerIds(tx, s.taskId, 1),
            }),
          );
          expect(park.applied).toBe(true);
          await db
            .update(tasks)
            .set({ dormantReleasedAt: new Date(), dormancyStartedAt: new Date() })
            .where(eq(tasks.id, s.taskId));
          await db
            .update(agents)
            .set({ intentionalStopAt: new Date(), stopReason: DORMANCY_PARK_STOP_REASON })
            .where(eq(agents.id, s.coordinator.id));
        }
        const input = {
          taskId: s.taskId,
          projectId: s.projectId,
          planId,
          userId: s.userId,
          commandId: ulid(),
          instructions: "Revise the evidence",
        };
        expect((await resolveTaskState(db, s.taskId))?.availableActions).toContainEqual(
          expect.objectContaining({
            kind: "request_replanning",
            ownerKind: "plan",
            ownerId: planId,
          }),
        );
        const first = await requestTaskReplanning(db, input);
        expect(await requestTaskReplanning(db, input)).toEqual(first);
        const [cardAfter] = await db
          .select()
          .from(slackResultCardProjections)
          .where(eq(slackResultCardProjections.attemptId, submitted.attemptId));
        expect(cardAfter?.generation).toBe((cardBefore?.generation ?? 0) + 1);
        expect(cardAfter?.desiredRender).not.toEqual(cardBefore?.desiredRender);
        if (!cardAfter) throw new Error("Result card projection missing");
        expect(await loadResultCardProjectionView(db, cardAfter)).toMatchObject({
          status: "changes_requested",
        });
        expect(
          await db.select().from(resultItems).where(eq(resultItems.attemptId, submitted.attemptId)),
        ).toEqual(frozenItems);
        expect(
          (await db.select().from(memoryStages).where(eq(memoryStages.id, stageId)))[0],
        ).toMatchObject({ status: "pending", revision: 1, content: "Preserved fact" });

        expect((await resolveTaskState(db, s.taskId))?.phase).toBe("plan");
        const [attempt] = await db
          .select()
          .from(resultAttempts)
          .where(eq(resultAttempts.id, submitted.attemptId));
        expect(attempt).toMatchObject({ state: "changes_requested", summary: "Frozen evidence" });
        const reviews = await db
          .select()
          .from(resultReviews)
          .where(eq(resultReviews.attemptId, submitted.attemptId));
        expect(reviews).toHaveLength(1);
        expect(reviews[0]).toMatchObject({
          decision: "changes_requested",
          state: "committed",
          feedback: input.instructions,
          actionEventId: first.eventId,
        });
        expect(
          await db
            .select()
            .from(taskDormantEpisodeOwners)
            .where(eq(taskDormantEpisodeOwners.taskId, s.taskId)),
        ).toHaveLength(0);
        if (dormant) {
          expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]).toMatchObject({
            dormancyStartedAt: null,
            dormantReleasedAt: null,
          });
          expect(
            (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0],
          ).toMatchObject({ intentionalStopAt: null, stopReason: null });
        }
        const session = buildMcpSession(s, "coordinator", { requirePlanApproval: true });
        const replacement = await mcpSubmitPlan(db, session, "Replacement", {
          commandId: ulid(),
          currentPlanId: planId,
        });
        await recordPlanApproval(db, {
          taskId: s.taskId,
          planId: replacement.planId,
          userId: s.userId,
        });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        const next = await commitResultSubmission(db, {
          taskId: s.taskId,
          projectId: s.projectId,
          coordinatorAgentId: s.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: { commandId: ulid(), summary: "Replacement evidence", include: [] },
          repository: null,
        });
        expect(next.attemptId).not.toBe(submitted.attemptId);
      } finally {
        if (originalPublicOrigin === undefined) delete process.env.UNC_PUBLIC_URL;
        else process.env.UNC_PUBLIC_URL = originalPublicOrigin;
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("preserves separately owned finding decisions and sends no extra cancellation notice", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "planning",
        coordinatorState: "idle",
        withWorker: true,
      });
      if (!s.worker) throw new Error("Validator missing");
      const planId = ulid();
      await installExactCurrentPlanSnapshot(db, { taskId: s.taskId, planId, content: "Plan" });
      await db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      await updateTaskPolicy(db, s.taskId, {
        deliveryCode: "not_required",
        resultRequirement: "required",
      });
      const result = await commitResultSubmission(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        coordinatorAgentId: s.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: ulid(), summary: "Review", include: [] },
        repository: null,
      });
      const round = await seedValidationRound(db, s, {
        target: { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId },
        passes: [
          {
            kind: "result",
            status: "running",
            requestedRoleId: s.workerRoleId,
            requestedRoleSlug: "worker",
            purpose: "fresh",
            isReverification: false,
            requesterKind: "user",
            requesterUserId: s.userId,
          },
        ],
      });
      const pass = round.passes[0];
      if (!pass) throw new Error("Pass missing");
      const finding = await seedPendingDecisionFinding(db, s, {
        validationId: pass.id,
        validatorAgentId: s.worker.id,
        proposal: "Keep the owner choice open",
      });
      await requestTaskReplanning(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        planId,
        userId: s.userId,
        commandId: ulid(),
        instructions: "Plan without deciding that scope question",
      });
      await dispatchValidationCancellationNotices(db, s.taskId);
      expect(
        (
          await db
            .select()
            .from(validationFindings)
            .where(eq(validationFindings.id, finding.findingId))
        )[0],
      ).toMatchObject({ status: "open", decisionStatus: "pending" });
      const cancelledRound = (
        await db.select().from(validationRounds).where(eq(validationRounds.id, round.roundId))
      )[0];
      expect(cancelledRound?.status).toBe("cancelled");
      expect(cancelledRound?.noticeSentAt).toBeInstanceOf(Date);
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, s.taskId));
      expect(pending).toHaveLength(1);
      expect(pending[0]?.notificationId).toMatch(/^replanning:/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["execute", "assess", "execute-dormant", "assess-dormant"] as const)(
    "plans a no-Plan successful follow-up in %s without changing its cycle or history",
    async (phase) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "idle",
          withWorker: false,
          requirePlanApproval: true,
        });
        const historicalPlan = ulid();
        await installExactCurrentPlanSnapshot(db, {
          taskId: s.taskId,
          planId: historicalPlan,
          content: "Historical",
        });
        await recordPlanApproval(db, {
          taskId: s.taskId,
          planId: historicalPlan,
          userId: s.userId,
        });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        const [executing] = await db
          .select()
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        await db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId: s.taskId,
            dedupeKey: ulid(),
            previousLifecycleEventId: executing?.lastLifecycleEventId ?? null,
            source: "user",
            payload: { type: "TaskCompleted", cycle: 1, cause: "user" },
            lockOwners: (tx) => readLifecycleOwnerIds(tx, s.taskId, 1),
          }),
        );
        await db.update(plans).set({ isCurrent: false }).where(eq(plans.id, historicalPlan));
        const [closed] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
        const reopened = await db.transaction((tx) =>
          appendAndProjectTaskLifecycle(tx, {
            taskId: s.taskId,
            dedupeKey: ulid(),
            previousLifecycleEventId: closed?.lastLifecycleEventId ?? null,
            source: "user",
            payload: { type: "TaskReopened", cycle: 2, previousCycle: 1 },
          }),
        );
        expect(reopened.applied).toBe(true);
        await db.insert(taskFollowupCycleOwners).values({
          taskId: s.taskId,
          cycle: 2,
          reopenedEventId: reopened.event.id,
          agentId: s.coordinator.id,
          executionGeneration: 0,
          branchName: "followup",
          closedEventId: closed?.lastLifecycleEventId ?? "",
        });
        if (phase.startsWith("assess")) {
          await updateTaskPolicy(db, s.taskId, {
            deliveryCode: "not_required",
            resultRequirement: "required",
          });
          await commitResultSubmission(db, {
            taskId: s.taskId,
            projectId: s.projectId,
            coordinatorAgentId: s.coordinator.id,
            executionGeneration: 0,
            expectedCycle: 2,
            request: { commandId: ulid(), summary: "Follow-up evidence", include: [] },
            repository: null,
          });
        }
        if (phase.endsWith("dormant")) {
          const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
          await db.transaction((tx) =>
            appendAndProjectTaskLifecycle(tx, {
              taskId: s.taskId,
              dedupeKey: ulid(),
              previousLifecycleEventId: state?.lastLifecycleEventId ?? null,
              source: "system",
              payload: {
                type: "TaskBecameDormant",
                cycle: 2,
                phase: phase.startsWith("assess") ? "assess" : "execute",
              },
              lockOwners: (tx) => readLifecycleOwnerIds(tx, s.taskId, 2),
            }),
          );
        }
        const action = { kind: "request_followup_planning", ownerKind: "task", ownerId: null };
        expect((await resolveTaskState(db, s.taskId))?.availableActions).toContainEqual(
          expect.objectContaining(action),
        );
        const input = {
          taskId: s.taskId,
          projectId: s.projectId,
          planId: null,
          expectedCycle: 2,
          userId: s.userId,
          commandId: ulid(),
          instructions: "Keep follow-up work and plan",
        };
        await expect(requestTaskReplanning(db, { ...input, expectedCycle: 1 })).rejects.toThrow();
        const before = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0];
        const first = await requestTaskReplanning(db, input);
        expect(await requestTaskReplanning(db, input)).toEqual(first);
        // The audit row and the delivered request both render as system rows.
        const notices = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
        const rendered = notices
          .map((row) => uiEventWireFromRowOrNull(row))
          .map((wire) => (wire ? mapUiEventWireToTranscriptEvent(wire) : null))
          .flatMap((ev) =>
            ev?.kind === "system" && ev.inputKind === "replanning_notice" ? [ev.text] : [],
          );
        expect(rendered).toEqual([
          `Return to planning for this follow-up.\n\n${input.instructions}`,
          formatReplanningRequest(input.instructions, 0, 0, true),
        ]);

        expect(await resolveTaskState(db, s.taskId)).toMatchObject({
          phase: "plan",
          cycle: 2,
          currentPlanId: null,
        });
        expect((await loadTaskLifecycleReplay(db, s.taskId)).state).toMatchObject({
          phase: "plan",
          cycle: 2,
        });
        expect(
          (await db.select().from(plans).where(eq(plans.id, historicalPlan)))[0],
        ).toMatchObject({ approvalStatus: "approved", isCurrent: false });
        const after = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0];
        expect(after?.branchName).toBe(before?.branchName);
        expect(after?.sessionId).toBe(before?.sessionId);
        expect(
          await db
            .select()
            .from(taskFollowupCycleOwners)
            .where(eq(taskFollowupCycleOwners.taskId, s.taskId)),
        ).toHaveLength(1);
        const session = buildMcpSession(s, "coordinator", { requirePlanApproval: true });
        const submitted = await mcpSubmitPlan(db, session, "First follow-up Plan", {
          commandId: ulid(),
          currentPlanId: null,
        });
        await recordPlanApproval(db, {
          taskId: s.taskId,
          planId: submitted.planId,
          userId: s.userId,
        });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({
          phase: "execute",
          cycle: 2,
          mode: ["followup"],
        });
        await expect(requestTaskReplanning(db, { ...input, commandId: ulid() })).rejects.toThrow();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
