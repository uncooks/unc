import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import {
  expectProducedNotification,
  notificationRow,
  raiseTestNotification,
} from "../helpers/notifications";
import { actionCredentials } from "../helpers/action-envelope";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { setUiFanoutAdmissionForTests } from "@/server/ui/membership-authority";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import {
  plans,
  userNotifications,
  events,
  pendingAgentInputs,
  agents,
  tasks,
  taskEffects,
  taskPlanCycleClaims,
  todos,
  taskStates,
} from "@/server/db/schema";
import { createExactPlanApprovalInput } from "@/server/task-state/plan-approval-owners";
import { ExactPlanApprovalOwnerConflictError } from "@/server/engine/validation-rounds";
import { PLAN_APPROVED } from "@/server/engine/messages";
import {
  mcpSubmitPlan,
  releaseApprovedPlan,
  recordPlanApproval,
  recordGoaliePlanApproval,
} from "@/server/engine/plan";
import { mcpAskUser } from "@/server/engine/todo-create";
import { scaffoldTask, buildMcpSession, updateTaskPolicy } from "../helpers/fixtures";
import { observeCreation } from "../helpers/creation-publication";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { pinTaskRuntime } from "@/server/engine/runtime-pinning";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";
import { resolveTaskState } from "@/server/task-state/resolve";
import { resolvePreviousPlan } from "@/server/engine/task-views";
import { formatPlanRevisionRefById } from "@/server/engine/plan-refs";
import { routeMentionsAfterCommit } from "@/server/engine/chat-mentions";

vi.mock("@/server/engine/chat-mentions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/engine/chat-mentions")>();
  return { ...actual, routeMentionsAfterCommit: vi.fn(actual.routeMentionsAfterCommit) };
});
const mentionRouting = vi.mocked(routeMentionsAfterCommit);

/** The hub reads only `readyState` and `send`. */
class MockWebSocket {
  readyState = 1;
  sent: string[] = [];
  send(data: string): void {
    this.sent.push(data);
  }
}

function watchTask(
  taskId: string,
  scaffold: { accountId: string; projectId: string; userId: string },
): MockWebSocket {
  const socket = new MockWebSocket();
  registerUiTaskSubscriber(
    taskId,
    // eslint-disable-next-line @typescript-eslint/no-restricted-types -- a stub socket for the fan-out assertion
    socket as unknown as WebSocket,
    "verbose",
    {
      membershipId: "member-1",
      accountId: scaffold.accountId,
      userId: scaffold.userId,
      projectId: scaffold.projectId,
    },
  );
  return socket;
}

function frameTypes(socket: MockWebSocket): string[] {
  return socket.sent.map((frame) => (JSON.parse(frame) as { eventType: string }).eventType);
}

async function insertCurrentPlan(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
  content = "Phase 1: do X",
): Promise<string> {
  const id = ulid();
  await installExactCurrentPlanSnapshot(db, {
    planId: id,
    taskId,
    content,
  });
  return id;
}

async function bindOpenQuestion(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
): Promise<void> {
  await db
    .update(taskStates)
    .set({ phase: "plan", planGate: "authoring" })
    .where(eq(taskStates.taskId, taskId));
}

async function attachCoordinatorRuntime(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  accountId: string,
  coordinatorId: number,
): Promise<string> {
  const { runtimeId } = await createTestRuntime(db, { accountId });
  await db.update(agents).set({ runtimeId }).where(eq(agents.id, coordinatorId));
  return runtimeId;
}

function buildTestCtx(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  s: Awaited<ReturnType<typeof scaffoldTask>>,
) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

beforeEach(() => {
  resetUiHubForTests();
  setUiFanoutAdmissionForTests(() => true);
});

afterEach(() => {
  setUiFanoutAdmissionForTests(undefined);
  resetUiHubForTests();
});

describe("plan approval/rejection with unknown coordinator", () => {
  describe("approvePlan", () => {
    it("releases an approved Plan directly despite historical queue membership", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "unknown",
          withWorker: false,
          requirePlanApproval: true,
        });
        const runtimeId = await attachCoordinatorRuntime(db, s.accountId, s.coordinator.id);
        await pinTaskRuntime(db, s.taskId, runtimeId);

        const planId = await insertCurrentPlan(db, s.taskId);
        await recordPlanApproval(db, { taskId: s.taskId, planId, userId: s.userId });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });

        expect(await db.select().from(pendingAgentInputs)).toEqual([
          expect.objectContaining({
            kind: "plan_verdict",
            notificationId: `plan-approval:${planId}`,
          }),
        ]);
        const wake = (await db.select().from(taskEffects)).filter(
          (e) => e.effectKind === "runtime_wake",
        );
        expect(wake).toHaveLength(1);
        expect(wake[0]?.payload).not.toHaveProperty("schedulerClaimId");
        await releaseApprovedPlan(db, { taskId: s.taskId });
        expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("releases an automatically approved Plan from submit_plan", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "working",
          withWorker: false,
          requirePlanApproval: false,
        });
        const submitted = await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "auto plan");
        expect(submitted.approval_status).toBe("approved");
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("holds a user-managed child Plan for member approval, never the goalie", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "idle",
          withWorker: false,
          requirePlanApproval: true,
        });
        const goal = await scaffoldTask(db, {
          accountId: s.accountId,
          userId: s.userId,
          taskNumber: 2,
          taskSlug: "plan-goal",
          withWorker: false,
          taskStatus: "running",
          coordinatorState: "idle",
        });
        await updateTaskPolicy(db, goal.taskId, { kind: "goal", projectId: s.projectId });
        await updateTaskPolicy(db, s.taskId, {
          goalTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
          userManaged: true,
        });
        const submitted = await mcpSubmitPlan(
          db,
          buildMcpSession(s, "coordinator"),
          "Member-owned Plan",
        );
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ planGate: "awaiting_user" });
        expect(
          await db.select().from(userNotifications).where(eq(userNotifications.taskId, s.taskId)),
        ).toEqual([expect.objectContaining({ category: "planApproval", userId: s.userId })]);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).some(
            (effect) => effect.originKey.startsWith("goal_plan_submit"),
          ),
        ).toBe(false);
        await expect(
          recordGoaliePlanApproval(db, {
            taskId: s.taskId,
            planId: submitted.planId,
            commandId: "forbidden-goalie-plan",
            actor: {
              goalTaskId: goal.taskId,
              goalieAgentId: goal.coordinator.id,
              goalieExecutionGeneration: 1,
            },
          }),
        ).rejects.toThrow("user-managed child: Plan approval belongs to members");
        await taskOrchestrationRouter.createCaller(buildTestCtx(db, s)).approvePlan({
          projectId: s.projectId,
          taskId: s.taskId,
          ...(await actionCredentials(db, s.taskId, "approve_plan")),
        });
        expect(await db.select().from(plans).where(eq(plans.id, submitted.planId))).toEqual([
          expect.objectContaining({ approvalStatus: "approved" }),
        ]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects a rendered plan action after a newer plan becomes current", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "unknown",
          withWorker: false,
          requirePlanApproval: true,
        });
        const firstPlanId = await insertCurrentPlan(db, s.taskId, "rendered plan A");
        const [state] = await db
          .select({ cycle: taskStates.cycle, revision: taskStates.lifecycleVersion })
          .from(taskStates)
          .where(eq(taskStates.taskId, s.taskId));
        if (!state) throw new Error("missing task state");
        const submitted = await mcpSubmitPlan(
          db,
          buildMcpSession(s, "coordinator", { requirePlanApproval: true }),
          "new plan B",
          { currentPlanId: firstPlanId },
        );
        const secondPlanId = submitted.planId;
        expect(state.cycle).toBe(1);

        const ctx = buildTestCtx(db, s);
        const rendered = {
          kind: "approve_plan" as const,
          ownerId: firstPlanId,
          ownerKind: "plan" as const,
        };
        const caller = taskOrchestrationRouter.createCaller(ctx);
        await expect(
          caller.approvePlan({
            projectId: s.projectId,
            taskId: s.taskId,
            action: rendered,
            commandId: ulid(),
          }),
        ).rejects.toThrow(/^Plan \S+ is no longer current \(current: \S+\)$/);

        const planRows = await db.select().from(plans).where(eq(plans.taskId, s.taskId));
        expect(planRows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              id: firstPlanId,
              approvalStatus: "rejected",
              isCurrent: false,
            }),
            expect.objectContaining({
              id: secondPlanId,
              approvalStatus: "pending",
              isCurrent: true,
            }),
          ]),
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("refuses approval across projects or without a current pending Plan", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "planning", withWorker: false });
        const foreign = await scaffoldTask(db, {
          accountId: s.accountId,
          userId: s.userId,
          taskStatus: "planning",
          withWorker: false,
        });
        const planId = await insertCurrentPlan(db, foreign.taskId);
        const caller = taskOrchestrationRouter.createCaller(buildTestCtx(db, s));
        await expect(
          caller.approvePlan({
            projectId: s.projectId,
            taskId: foreign.taskId,
            commandId: ulid(),
            action: { kind: "approve_plan", ownerKind: "plan", ownerId: planId },
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          caller.approvePlan({
            projectId: s.projectId,
            taskId: s.taskId,
            commandId: ulid(),
            action: { kind: "approve_plan", ownerKind: "plan", ownerId: planId },
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect((await db.select().from(plans).where(eq(plans.id, planId)))[0]?.approvalStatus).toBe(
          "pending",
        );
        expect(await resolveTaskState(db, foreign.taskId)).toMatchObject({ phase: "plan" });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("wakes an idle-TTL-rested coordinator into a fresh incarnation at turn epoch 0", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "unknown",
          withWorker: false,
          requirePlanApproval: true,
        });
        const runtimeId = await attachCoordinatorRuntime(db, s.accountId, s.coordinator.id);
        const restedIncarnationId = crypto.randomUUID();
        await db
          .update(agents)
          .set({
            turnIncarnationId: restedIncarnationId,
            turnEpoch: 3,
            stopReason: "idle_ttl",
            intentionalStopAt: new Date(),
          })
          .where(eq(agents.id, s.coordinator.id));
        await insertCurrentPlan(db, s.taskId);

        await taskOrchestrationRouter.createCaller(buildTestCtx(db, s)).approvePlan({
          projectId: s.projectId,
          taskId: s.taskId,
          ...(await actionCredentials(db, s.taskId, "approve_plan")),
        });

        const [coord] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        expect(coord?.turnIncarnationId).not.toBe(restedIncarnationId);
        expect(coord?.turnEpoch).toBe(0);
        expect(coord).toMatchObject({ stopReason: null, intentionalStopAt: null });
        const wakes = await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake")));
        expect(wakes).toHaveLength(1);
        expect(wakes[0]).toMatchObject({
          runtimeId,
          spawnIncarnationId: coord?.turnIncarnationId,
          turnEpoch: null,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("queues message when coordinator is unknown", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "unknown",
          withWorker: false,
          requirePlanApproval: true,
        });
        const runtimeId = await attachCoordinatorRuntime(db, s.accountId, s.coordinator.id);

        // Insert a pending plan
        await insertCurrentPlan(db, s.taskId);
        const viewer = watchTask(s.taskId, s);

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = taskOrchestrationRouter.createCaller(ctx);

        // Should not throw
        await expect(
          caller.approvePlan({
            projectId: s.projectId,
            taskId: s.taskId,
            ...(await actionCredentials(db, s.taskId, "approve_plan")),
          }),
        ).resolves.toMatchObject({ ok: true });

        // Check pendingAgentInputs has 1 row targeting coordinator
        const pendingInputs = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, s.taskId),
              eq(pendingAgentInputs.targetAgentId, s.coordinator.id),
            ),
          );
        expect(pendingInputs).toHaveLength(1);
        expect(pendingInputs[0]?.payload).toContain("Plan approved");

        // Check coordinator state is still "unknown" (NOT "idle")
        const coordRows = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        expect(coordRows).toHaveLength(1);
        expect(coordRows[0]?.state).toBe("unknown");
        expect(coordRows[0]?.runtimeId).toBe(runtimeId);
        expect(coordRows[0]?.turnIncarnationId).not.toBeNull();

        const wakeEffects = await db
          .select()
          .from(taskEffects)
          .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_wake")));
        expect(wakeEffects).toHaveLength(1);
        expect(wakeEffects[0]).toMatchObject({
          runtimeId,
          agentId: String(s.coordinator.id),
          executionGeneration: coordRows[0]?.executionGeneration,
          spawnIncarnationId: coordRows[0]?.turnIncarnationId,
        });

        // Check task status is "running"
        const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(taskRows).toHaveLength(1);
        expect(await readTaskStatus(db, taskRows[0]?.id)).toBe("running");

        // Check plan approvalStatus is "approved"
        const planRows = await db.select().from(plans).where(eq(plans.taskId, s.taskId));
        expect(planRows).toHaveLength(1);
        expect(planRows[0]?.approvalStatus).toBe("approved");

        const rows = await db
          .select()
          .from(events)
          .where(eq(events.taskId, s.taskId))
          .orderBy(events.id);
        const verdict = rows.find((row) => row.eventType === "SystemInput");
        const audit = rows.find((row) => row.eventType === "UserApprovePlan");
        if (!verdict || !audit) throw new Error("plan approval wrote neither row");
        expect(audit.id.localeCompare(verdict.id)).toBeLessThan(0);
        // Approval publishes its audit before release creates the verdict.
        expect(
          frameTypes(viewer).filter((type) => ["SystemInput", "UserApprovePlan"].includes(type)),
        ).toEqual(["UserApprovePlan", "SystemInput"]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("flips task to running even when the idle coordinator wake delivery fails", async () => {
      // Regression: an idle coordinator's wake is a direct SendInput awaiting a
      // runtime ACK. With no connected runtime that throws. The planning→running
      // flip must still happen so the plan-gate clears (previously the throw
      // aborted the flip, leaving plan=approved but task stuck in planning).
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "idle",
          withWorker: false,
          requirePlanApproval: true,
        });

        await insertCurrentPlan(db, s.taskId);

        const ctx = {
          db,
          session: {
            session: {
              id: "sess-test",
              userId: s.userId,
              expiresAt: new Date(Date.now() + 86400_000),
              token: "test",
              createdAt: new Date(),
              updatedAt: new Date(),
              activeOrganizationId: s.accountId,
            },
            user: {
              id: s.userId,
              name: "test",
              email: "test@test.local",
              emailVerified: true,
              image: null,
              createdAt: new Date(),
              updatedAt: new Date(),
            },
          },
        };

        const caller = taskOrchestrationRouter.createCaller(ctx);

        // Must not throw despite the failed coordinator wake.
        await expect(
          caller.approvePlan({
            projectId: s.projectId,
            taskId: s.taskId,
            ...(await actionCredentials(db, s.taskId, "approve_plan")),
          }),
        ).resolves.toMatchObject({ ok: true });

        // Task flipped to running — the gate is now cleared.
        const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        expect(await readTaskStatus(db, taskRows[0]?.id)).toBe("running");

        // Plan is approved.
        const planRows = await db.select().from(plans).where(eq(plans.taskId, s.taskId));
        expect(planRows[0]?.approvalStatus).toBe("approved");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("rejectPlan", () => {
    it("puts the coordinator's copy of the verdict on the wire before the audit row", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "idle",
          withWorker: false,
          requirePlanApproval: true,
        });
        await insertCurrentPlan(db, s.taskId);
        const viewer = watchTask(s.taskId, s);
        const caller = taskOrchestrationRouter.createCaller(buildTestCtx(db, s));
        await expect(
          caller.rejectPlan({
            projectId: s.projectId,
            taskId: s.taskId,
            feedback: "Needs more detail",
            ...(await actionCredentials(db, s.taskId, "reject_plan")),
          }),
        ).resolves.toMatchObject({ ok: true });

        const rows = await db
          .select()
          .from(events)
          .where(eq(events.taskId, s.taskId))
          .orderBy(events.id);
        const verdict = rows.find((row) => row.eventType === "SystemInput");
        const audit = rows.find((row) => row.eventType === "UserRejectPlan");
        if (!verdict || !audit) throw new Error("plan rejection wrote neither row");
        // The verdict is inserted first and carries the lower id. A client that
        // received the audit row and dropped before the second publish would
        // reconnect at the audit's id, and the verdict would sit below that
        // cursor forever — so the wire order has to follow the insert order.
        expect(verdict.id.localeCompare(audit.id)).toBeLessThan(0);
        expect(
          frameTypes(viewer).filter((type) => ["SystemInput", "UserRejectPlan"].includes(type)),
        ).toEqual(["SystemInput", "UserRejectPlan"]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it.each([undefined, "Rework the rollout"])(
      "stores comments and optional feedback (%s) on the audit row",
      async (feedback) => {
        const { db, pglite } = await createTestDatabase();
        try {
          const s = await scaffoldTask(db, {
            taskStatus: "planning",
            coordinatorState: "idle",
            withWorker: false,
            requirePlanApproval: true,
          });
          await insertCurrentPlan(db, s.taskId);
          const caller = taskOrchestrationRouter.createCaller(buildTestCtx(db, s));
          const comments = [
            { quote: "Step 2", body: "Needs a rollback." },
            { quote: "", body: "Also add tests." },
          ];
          await expect(
            caller.rejectPlan({
              projectId: s.projectId,
              taskId: s.taskId,
              comments,
              ...(feedback ? { feedback } : {}),
              ...(await actionCredentials(db, s.taskId, "reject_plan")),
            }),
          ).resolves.toMatchObject({ ok: true });

          const [audit] = await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserRejectPlan")));
          expect(audit?.payload).toMatchObject({ commentCount: 2, comments });
          if (feedback) expect(audit?.payload).toHaveProperty("feedback", feedback);
          else expect(audit?.payload).not.toHaveProperty("feedback");
        } finally {
          await destroyTestDatabase(pglite);
        }
      },
    );

    it("refuses whitespace-only feedback with no comments and leaves the plan pending", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "idle",
          withWorker: false,
          requirePlanApproval: true,
        });
        const planId = await insertCurrentPlan(db, s.taskId);
        const caller = taskOrchestrationRouter.createCaller(buildTestCtx(db, s));
        await expect(
          caller.rejectPlan({
            projectId: s.projectId,
            taskId: s.taskId,
            feedback: "  ",
            ...(await actionCredentials(db, s.taskId, "reject_plan")),
          }),
        ).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: "Provide feedback or at least one comment",
        });
        expect((await db.select().from(plans).where(eq(plans.id, planId)))[0]?.approvalStatus).toBe(
          "pending",
        );
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserRejectPlan"))),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("durably queues one rejection and one repair effect across replay", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskStatus: "planning",
          coordinatorState: "unknown",
          withWorker: false,
          requirePlanApproval: true,
        });
        await insertCurrentPlan(db, s.taskId);
        const action = await actionCredentials(db, s.taskId, "reject_plan");
        const input = {
          projectId: s.projectId,
          taskId: s.taskId,
          feedback: "Needs more detail",
          ...action,
        };
        const caller = taskOrchestrationRouter.createCaller(buildTestCtx(db, s));

        await expect(caller.rejectPlan(input)).resolves.toMatchObject({ ok: true });
        await expect(caller.rejectPlan(input)).resolves.toMatchObject({ ok: true });

        const feedbackRows = await db
          .select()
          .from(pendingAgentInputs)
          .where(
            and(
              eq(pendingAgentInputs.taskId, s.taskId),
              eq(pendingAgentInputs.targetAgentId, s.coordinator.id),
            ),
          );
        expect(feedbackRows).toHaveLength(1);
        const rejectionAudits = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserRejectPlan")));
        expect(rejectionAudits).toHaveLength(1);
        expect(feedbackRows[0]?.payload).toContain("rejected");
        const spawnOwners = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, s.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          );
        expect(spawnOwners).toHaveLength(1);

        const coordRows = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        expect(coordRows).toHaveLength(1);
        expect(coordRows[0]?.state).toBe("unknown");

        const planRows = await db.select().from(plans).where(eq(plans.taskId, s.taskId));
        expect(planRows).toHaveLength(1);
        expect(planRows[0]?.approvalStatus).toBe("rejected");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

describe("user-question auto-close on plan actions", () => {
  function buildCtx(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    s: Awaited<ReturnType<typeof scaffoldTask>>,
  ) {
    return {
      db,
      session: {
        session: {
          id: "sess-test",
          userId: s.userId,
          expiresAt: new Date(Date.now() + 86400_000),
          token: "test",
          createdAt: new Date(),
          updatedAt: new Date(),
          activeOrganizationId: s.accountId,
        },
        user: {
          id: s.userId,
          name: "test",
          email: "test@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    };
  }

  it("resolve-writer matrix: submit-plan supersession, mcpSubmitPlan closes open user-target question todos", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const coord = buildMcpSession(s, "coordinator");
      const q = await mcpAskUser(db, coord, {
        user: "testuser",
        questions: [{ content: "which approach?" }],
      });
      const [questionCard] = await db
        .select()
        .from(userNotifications)
        .where(eq(userNotifications.subjectRef, `todo:${q.todoId}`));
      if (!questionCard) throw new Error("question card missing");
      await bindOpenQuestion(db, s.taskId);

      await mcpSubmitPlan(db, coord, "my plan content");

      expect((await notificationRow(db, questionCard.id)).state).toBe("resolved");
      const rows = await db.select().from(todos).where(eq(todos.id, q.todoId));
      expect(rows[0]?.completed).toBe(true);
      expect(rows[0]?.resolution).toContain("submit_plan");
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      const claims = await db
        .select()
        .from(taskPlanCycleClaims)
        .where(eq(taskPlanCycleClaims.taskId, s.taskId));
      expect(claims).toEqual([expect.objectContaining({ taskId: s.taskId, cycle: state?.cycle })]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("publishes taskListChanged on plan submission because plan content is searchable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "planning" });
      const observed = observeCreation(s);
      await mcpSubmitPlan(db, buildMcpSession(s, "coordinator"), "plan with a searchable keyword");
      expect(observed.signals.filter((signal) => signal.type === "taskListChanged")).toEqual([
        { type: "taskListChanged", projectId: s.projectId },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("submit_plan refuses a brief-only task whose title and content were never filled", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "planning", withWorker: false });
      const coord = buildMcpSession(s, "coordinator");
      await db
        .update(tasks)
        .set({ title: "", content: "", brief: "make the thing work" })
        .where(eq(tasks.id, s.taskId));

      await expect(mcpSubmitPlan(db, coord, "a plan written off the brief")).rejects.toThrow(
        /no title, no content[\s\S]*fill_task_details/,
      );
      expect(await db.select().from(plans).where(eq(plans.taskId, s.taskId))).toEqual([]);

      // Filling the details the coordinator skipped unblocks the same submit.
      await db
        .update(tasks)
        .set({ title: "Make the thing work", content: "Detailed content." })
        .where(eq(tasks.id, s.taskId));
      const submitted = await mcpSubmitPlan(db, coord, "a plan written off the brief");
      expect(submitted.planId).toBeTruthy();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolve-writer matrix: plan predecessor rejection, submit_plan refuses a stale current_plan_id", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "planning",
        withWorker: false,
        requirePlanApproval: true,
      });
      const coord = buildMcpSession(s, "coordinator");

      // The exact current Plan is the request admission owner.
      const first = await mcpSubmitPlan(db, coord, "first plan", {
        currentPlanId: null,
      });
      expect(first.planId).toBeTruthy();
      const firstCard = await expectProducedNotification(
        db,
        s,
        "planApproval",
        `plan:${first.planId}`,
      );

      // A resubmit that still believes there is no plan is a real conflict.
      await expect(
        mcpSubmitPlan(db, coord, "second plan", { currentPlanId: null }),
      ).rejects.toThrow(/the current plan is/);

      // Naming the Plan it replaces admits the resubmission.
      const second = await mcpSubmitPlan(db, coord, "second plan", {
        currentPlanId: first.planId,
      });
      expect((await resolvePreviousPlan(db, s.taskId))?.id).toBe(first.planId);
      expect(second.planId).toBeTruthy();
      expect((await notificationRow(db, firstCard.id)).state).toBe("resolved");
      await expectProducedNotification(db, s, "planApproval", `plan:${second.planId}`);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolve-writer matrix: terminal close and reopen, keeps one plan number through revisions and allocates a new number after reopen", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "planning",
        withWorker: false,
        requirePlanApproval: true,
      });
      const coord = buildMcpSession(s, "coordinator");
      const first = await mcpSubmitPlan(db, coord, "first plan", { currentPlanId: null });
      const second = await mcpSubmitPlan(db, coord, "second plan", {
        currentPlanId: first.planId,
      });

      const activeCard = await expectProducedNotification(
        db,
        s,
        "planApproval",
        `plan:${second.planId}`,
      );
      const beforeClose = await resolveTaskState(db, s.taskId);
      if (!beforeClose) throw new Error("plan task state missing");
      await claimTaskCloseTransition(db, s.taskId, {
        status: "failed",
        cause: "other",
        commandId: `test:plan-number-close:${s.taskId}`,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        expectedRevision: beforeClose.revision,
        eagerDevNotification: false,
      });
      expect((await notificationRow(db, activeCard.id)).state).toBe("resolved");
      const closed = await resolveTaskState(db, s.taskId);
      if (closed?.phase !== "closed") throw new Error("plan task did not close");
      const staleAfterClose = await raiseTestNotification(db, s, {
        category: "planApproval",
        subjectRef: `plan:${second.planId}`,
      });
      await runGuardedReopenCommand(db, {
        taskId: s.taskId,
        terminalEventId: closed.transitionId,
        commandId: `test:plan-number-reopen:${s.taskId}`,
        expectedRevision: closed.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase: "plan" },
      });
      expect((await notificationRow(db, staleAfterClose.id)).state).toBe("resolved");
      const third = await mcpSubmitPlan(db, coord, "third plan", { currentPlanId: null });
      expect(await resolvePreviousPlan(db, s.taskId)).toBeNull();
      expect(
        await formatPlanRevisionRefById(db, {
          projectId: s.projectId,
          projectSlug: s.projectSlug,
          taskId: s.taskId,
          planId: third.planId,
        }),
      ).toBe(`unc://${s.projectSlug}/plan/2-1`);

      const numbered = await db
        .select({ id: plans.id, number: taskPlanCycleClaims.number, revision: plans.revision })
        .from(plans)
        .innerJoin(
          taskPlanCycleClaims,
          and(
            eq(taskPlanCycleClaims.taskId, plans.taskId),
            eq(taskPlanCycleClaims.cycle, plans.cycle),
          ),
        )
        .where(eq(plans.taskId, s.taskId));
      expect(numbered).toEqual(
        expect.arrayContaining([
          { id: first.planId, number: 1, revision: 1 },
          { id: second.planId, number: 1, revision: 2 },
          { id: third.planId, number: 2, revision: 1 },
        ]),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolve-writer matrix: recordPlanApproval, approvePlan closes open user-target question todos", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "planning",
        coordinatorState: "unknown",
        withWorker: false,
        requirePlanApproval: true,
      });
      await attachCoordinatorRuntime(db, s.accountId, s.coordinator.id);
      const coord = buildMcpSession(s, "coordinator", { requirePlanApproval: true });
      const q = await mcpAskUser(db, coord, {
        user: "testuser",
        questions: [{ content: "which approach?" }],
      });
      await bindOpenQuestion(db, s.taskId);
      const questionCard = (
        await db
          .select()
          .from(userNotifications)
          .where(eq(userNotifications.subjectRef, `todo:${q.todoId}`))
      )[0];
      const planId = await insertCurrentPlan(db, s.taskId, "plan");
      const planCard = await raiseTestNotification(db, s, {
        category: "planApproval",
        subjectRef: `plan:${planId}`,
      });

      const peerId = await createParticipationPeer(db, s.accountId);
      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, { ...s, userId: peerId }));
      await caller.approvePlan({
        projectId: s.projectId,
        taskId: s.taskId,
        ...(await actionCredentials(db, s.taskId, "approve_plan")),
      });

      await expectTaskParticipation(db, s.taskId, s.userId, [peerId]);
      expect((await notificationRow(db, planCard.id)).state).toBe("resolved");
      // The plan card replaces the amber question row before the plan action.
      expect(questionCard?.id).toBe(planCard.id);
      const rows = await db.select().from(todos).where(eq(todos.id, q.todoId));
      expect(rows[0]?.completed).toBe(true);
      expect(rows[0]?.resolution).toContain("plan approval");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("resolve-writer matrix: recordPlanRejection, rejectPlan closes open user-target question todos", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "planning",
        coordinatorState: "unknown",
        withWorker: false,
        requirePlanApproval: true,
      });
      const coord = buildMcpSession(s, "coordinator", { requirePlanApproval: true });
      const q = await mcpAskUser(db, coord, {
        user: "testuser",
        questions: [{ content: "which approach?" }],
      });
      await bindOpenQuestion(db, s.taskId);
      const questionCard = (
        await db
          .select()
          .from(userNotifications)
          .where(eq(userNotifications.subjectRef, `todo:${q.todoId}`))
      )[0];
      const planId = await insertCurrentPlan(db, s.taskId, "plan");
      const planCard = await raiseTestNotification(db, s, {
        category: "planApproval",
        subjectRef: `plan:${planId}`,
      });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const rejection = await caller.rejectPlan({
        projectId: s.projectId,
        taskId: s.taskId,
        feedback: "not good",
        ...(await actionCredentials(db, s.taskId, "reject_plan")),
      });
      expect(rejection.commandOutcome.settleBy).toBe("event");
      const [drawn] = await db
        .select()
        .from(events)
        .where(eq(events.id, rejection.commandOutcome.eventId ?? ""));
      expect(drawn?.payload).toMatchObject({
        type: "UserRejectPlan",
        commandId: rejection.commandOutcome.commandId,
      });

      expect((await notificationRow(db, planCard.id)).state).toBe("resolved");
      // The plan card replaces the amber question row before the plan action.
      expect(questionCard?.id).toBe(planCard.id);
      const rows = await db.select().from(todos).where(eq(todos.id, q.todoId));
      expect(rows[0]?.completed).toBe(true);
      expect(rows[0]?.resolution).toContain("plan rejection");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("requestReplanning browser action", () => {
  it("requires the exact Plan envelope and replays accepted requests", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "planning", coordinatorState: "idle" });
      const planId = await insertCurrentPlan(db, s.taskId);
      await db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, s.taskId));
      await db.update(plans).set({ approvalStatus: "approved" }).where(eq(plans.id, planId));
      const caller = taskOrchestrationRouter.createCaller(buildTestCtx(db, s));
      const input = {
        projectId: s.projectId,
        taskId: s.taskId,
        commandId: ulid(),
        instructions: "Handle cancellation.",
        action: {
          kind: "request_replanning" as const,
          ownerKind: "plan" as const,
          ownerId: planId,
        },
      };
      await expect(
        caller.requestReplanning({ ...input, action: { ...input.action, kind: "reject_plan" } }),
      ).rejects.toThrow("exact current Plan");
      const accepted = await caller.requestReplanning(input);
      expect(await caller.requestReplanning(input)).toEqual(accepted);
      await expect(
        caller.requestReplanning({ ...input, instructions: "é".repeat(3073) }),
      ).rejects.toThrow();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a task outside the caller's project without events or mention routing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const target = await scaffoldTask(db, { taskStatus: "planning", coordinatorState: "idle" });
      const planId = await insertCurrentPlan(db, target.taskId);
      await db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, target.taskId));
      await db.update(plans).set({ approvalStatus: "approved" }).where(eq(plans.id, planId));
      // An unrelated account, and a second project of the target's own account.
      const stranger = await scaffoldTask(db, { taskStatus: "planning" });
      const sibling = await scaffoldTask(db, {
        taskStatus: "planning",
        accountId: target.accountId,
        userId: target.userId,
      });
      const attempts = [
        { ctx: buildTestCtx(db, stranger), projectId: target.projectId },
        { ctx: buildTestCtx(db, stranger), projectId: stranger.projectId },
        { ctx: buildTestCtx(db, sibling), projectId: sibling.projectId },
      ];
      mentionRouting.mockClear();
      for (const attempt of attempts) {
        const commandId = ulid();
        await expect(
          taskOrchestrationRouter.createCaller(attempt.ctx).requestReplanning({
            projectId: attempt.projectId,
            taskId: target.taskId,
            commandId,
            instructions: "[@worker](agent://worker) handle cancellation.",
            action: { kind: "request_replanning", ownerKind: "plan", ownerId: planId },
          }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(
          await db
            .select({ id: events.id })
            .from(events)
            .where(eq(events.dedupeKey, `task-replanning:${commandId}`)),
        ).toEqual([]);
      }
      expect(
        await db
          .select({ id: taskEffects.id })
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, target.taskId),
              eq(taskEffects.effectKind, "chat_mention_route"),
            ),
          ),
      ).toEqual([]);
      expect(mentionRouting).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("exact plan approval input replay", () => {
  it.each([false, true])(
    "preserves an existing notice and its transcript, claimed=%s",
    async (claimed) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "planning", withWorker: false });
        const planId = await insertCurrentPlan(db, s.taskId);
        const input = {
          taskId: s.taskId,
          planId,
          eventId: ulid(),
          coordinatorAgentId: s.coordinator.id,
          coordinatorExecutionGeneration: 0,
          payload: PLAN_APPROVED,
        };
        const event = await db.transaction((tx) => createExactPlanApprovalInput(tx, input));
        expect(event?.payload).toMatchObject({ type: "SystemInput", kind: "plan_verdict" });
        if (claimed) {
          await db
            .update(pendingAgentInputs)
            .set({
              dispatchClaimedAt: new Date(),
              deliveryAttemptId: ulid(),
              sentSpawnIncarnationId: crypto.randomUUID(),
            })
            .where(eq(pendingAgentInputs.id, `plan-approval:${planId}`));
        }
        const originalRows = await db.select().from(pendingAgentInputs);
        const replayed = await db.transaction((tx) =>
          createExactPlanApprovalInput(tx, { ...input, eventId: ulid() }),
        );
        expect(replayed).toBeUndefined();
        expect(await db.select().from(pendingAgentInputs)).toEqual(originalRows);
        const transcript = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")));
        expect(transcript).toEqual([event]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["valid", "missing", "wrong", "unbound", "wrong-text", "wrong-source"] as const)(
    "requires a plan-verdict covering event for an unknown stored row kind: %s",
    async (coverage) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "planning", withWorker: false });
        const planId = await insertCurrentPlan(db, s.taskId);
        const input = {
          taskId: s.taskId,
          planId,
          eventId: ulid(),
          coordinatorAgentId: s.coordinator.id,
          coordinatorExecutionGeneration: 0,
          payload: PLAN_APPROVED,
        };
        const verdict = await db.transaction((tx) => createExactPlanApprovalInput(tx, input));
        if (verdict?.payload.type !== "SystemInput") throw new Error("missing verdict");
        expect(verdict.payload).toMatchObject({
          kind: "plan_verdict",
          pendingInputId: `plan-approval:${planId}`,
          text: PLAN_APPROVED,
        });
        await db
          .update(pendingAgentInputs)
          .set({
            kind: "unknown_persisted_input" as never,
          })
          .where(eq(pendingAgentInputs.id, `plan-approval:${planId}`));
        if (coverage === "missing") {
          await db.delete(events).where(eq(events.id, verdict.id));
        } else if (coverage !== "valid") {
          await db
            .update(events)
            .set({
              source: coverage === "wrong-source" ? "agent" : "system",
              payload: {
                ...verdict.payload,
                kind: coverage === "wrong" ? "review_notice" : "plan_verdict",
                text: coverage === "wrong-text" ? "Different approval" : PLAN_APPROVED,
                pendingInputId:
                  coverage === "unbound" ? "different-input" : `plan-approval:${planId}`,
              },
            })
            .where(eq(events.id, verdict.id));
        }
        const rows = await db.select().from(pendingAgentInputs);
        const transcript = await db.select().from(events).where(eq(events.taskId, s.taskId));
        const retry = db.transaction((tx) =>
          createExactPlanApprovalInput(tx, { ...input, eventId: ulid() }),
        );
        if (coverage === "valid") await expect(retry).resolves.toBeUndefined();
        else await expect(retry).rejects.toBeInstanceOf(ExactPlanApprovalOwnerConflictError);
        expect(await db.select().from(pendingAgentInputs)).toEqual(rows);
        expect(await db.select().from(events).where(eq(events.taskId, s.taskId))).toEqual(
          transcript,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["task", "agent", "kind", "plan", "payload", "notification"] as const)(
    "rejects a conflicting %s owner without changing its input or transcript",
    async (field) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "planning", withWorker: true });
        if (!s.worker) throw new Error("worker missing");
        const other = await scaffoldTask(db, {
          accountId: s.accountId,
          userId: s.userId,
          taskNumber: 2,
          taskSlug: "other-approval-owner",
          withWorker: false,
        });
        const planId = await insertCurrentPlan(db, s.taskId);
        const input = {
          taskId: s.taskId,
          planId,
          eventId: ulid(),
          coordinatorAgentId: s.coordinator.id,
          coordinatorExecutionGeneration: 0,
          payload: PLAN_APPROVED,
        };
        await db.transaction((tx) => createExactPlanApprovalInput(tx, input));
        const patches = {
          task: { taskId: other.taskId },
          agent: { targetAgentId: s.worker.id },
          kind: { kind: "memory_review" as const },
          plan: { refId: ulid() },
          payload: { payload: "Different approval" },
          notification: { notificationId: ulid() },
        };
        await db
          .update(pendingAgentInputs)
          .set(patches[field])
          .where(eq(pendingAgentInputs.id, `plan-approval:${planId}`));
        const originalRows = await db.select().from(pendingAgentInputs);
        await expect(
          db.transaction((tx) => createExactPlanApprovalInput(tx, input)),
        ).rejects.toBeInstanceOf(ExactPlanApprovalOwnerConflictError);
        expect(await db.select().from(pendingAgentInputs)).toEqual(originalRows);
        expect(
          await db
            .select()
            .from(events)
            .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput"))),
        ).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("approved Plan release exact start ownership", () => {
  const cases = [
    ["runtime_spawn", "pending"],
    ["runtime_spawn", "leased"],
    ["runtime_spawn", "ambiguous"],
    ["runtime_wake", "pending"],
    ["runtime_wake", "leased"],
    ["runtime_wake", "ambiguous"],
  ] as const;

  async function fixture(kind: (typeof cases)[number][0], state: (typeof cases)[number][1]) {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        taskStatus: "planning",
        coordinatorState: "unknown",
        withWorker: false,
      });
      const runtimeId = await attachCoordinatorRuntime(db, s.accountId, s.coordinator.id);
      await pinTaskRuntime(db, s.taskId, runtimeId);
      const planId = await insertCurrentPlan(db, s.taskId);
      await recordPlanApproval(db, { taskId: s.taskId, planId, userId: s.userId });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ turnIncarnationId: incarnation })
        .where(eq(agents.id, s.coordinator.id));
      const id = ulid();
      const future = new Date(Date.now() + 3_600_000);
      await db.insert(taskEffects).values({
        id,
        taskId: s.taskId,
        originKey: `projection:validation-notice:${id}`,
        originCycle: 1,
        effectKind: kind,
        target: String(s.coordinator.id),
        agentId: String(s.coordinator.id),
        executionGeneration: 0,
        runtimeId,
        spawnIncarnationId: incarnation,
        state,
        availableAt: future,
        payload: { reason: "validation settlement", restartBudget: "none" },
        demandAt: new Date(Date.now() - 30_000),
        demandOrderId: id,
        ...(state === "leased"
          ? { leaseToken: "retained-start-lease", leaseExpiresAt: future }
          : {}),
        ...(state === "ambiguous"
          ? {
              attemptState: "dispatched",
              dispatchedAt: new Date(Date.now() - 10_000),
              ambiguityDetail: "ACK lost",
            }
          : {}),
      });
      return { db, pglite, s, runtimeId, planId, incarnation, id };
    } catch (error) {
      await destroyTestDatabase(pglite);
      throw error;
    }
  }

  it.each(cases)(
    "reuses exact %s/%s ownership without rewriting launch metadata or duplicating approval",
    async (kind, state) => {
      const f = await fixture(kind, state);
      const { db, pglite, s, id, planId } = f;
      try {
        const [before] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
        const [agentBefore] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        await releaseApprovedPlan(db, { taskId: s.taskId });
        await releaseApprovedPlan(db, { taskId: s.taskId });
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
        const starts = (
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
        ).filter((e) => e.effectKind === "runtime_spawn" || e.effectKind === "runtime_wake");
        expect(starts).toEqual([before]);
        const [agentAfter] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        expect(agentAfter).toMatchObject({
          runtimeId: agentBefore?.runtimeId,
          executionGeneration: agentBefore?.executionGeneration,
          turnIncarnationId: agentBefore?.turnIncarnationId,
        });
        const inputs = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, s.taskId));
        expect(inputs.filter((row) => row.kind === "plan_verdict")).toEqual([
          expect.objectContaining({ notificationId: `plan-approval:${planId}` }),
        ]);
        const lifecycle = await db.select().from(events).where(eq(events.taskId, s.taskId));
        expect(lifecycle.filter((row) => row.payload.type === "TaskExecutionStarted")).toHaveLength(
          1,
        );
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("creates a fresh wake instead of adopting a different-generation start owner", async () => {
    const { db, pglite, s, id, incarnation } = await fixture("runtime_spawn", "pending");
    try {
      await db.update(taskEffects).set({ executionGeneration: 1 }).where(eq(taskEffects.id, id));
      const [otherGeneration] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
      await releaseApprovedPlan(db, { taskId: s.taskId });
      const starts = (
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))
      ).filter(
        (effect) => effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake",
      );
      expect(starts.find((effect) => effect.id === id)).toEqual(otherGeneration);
      expect(starts.filter((effect) => effect.executionGeneration === 0)).toEqual([
        expect.objectContaining({ effectKind: "runtime_wake", agentId: String(s.coordinator.id) }),
      ]);
      const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
      expect(coordinator?.turnIncarnationId).not.toBe(incarnation);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "execute" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["runtime", "target", "incarnation", "cycle", "terminal-incarnation"] as const)(
    "refuses a same-generation start with mismatched %s without rewriting it",
    async (mismatch) => {
      const f = await fixture("runtime_spawn", "pending");
      const { db, pglite, s, id } = f;
      try {
        if (mismatch === "runtime") {
          const other = await createTestRuntime(db, { accountId: s.accountId });
          await db
            .update(taskEffects)
            .set({ runtimeId: other.runtimeId })
            .where(eq(taskEffects.id, id));
        } else if (mismatch === "target")
          await db.update(taskEffects).set({ target: "999999" }).where(eq(taskEffects.id, id));
        else if (mismatch === "incarnation")
          await db
            .update(taskEffects)
            .set({ spawnIncarnationId: crypto.randomUUID() })
            .where(eq(taskEffects.id, id));
        else if (mismatch === "cycle")
          await db.update(taskEffects).set({ originCycle: 2 }).where(eq(taskEffects.id, id));
        else
          await db
            .update(agents)
            .set({ runtimeSpawnTerminalIncarnationId: f.incarnation })
            .where(eq(agents.id, s.coordinator.id));
        const before = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
        const [agentBefore] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        await expect(releaseApprovedPlan(db, { taskId: s.taskId })).rejects.toThrow(
          "coordinator start owner is stale",
        );
        expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId))).toEqual(
          before,
        );
        expect((await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0]).toEqual(
          agentBefore,
        );
        expect(await resolveTaskState(db, s.taskId)).toMatchObject({ phase: "plan" });
        expect(
          await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
        ).toEqual([]);
        expect(
          (await db.select().from(events).where(eq(events.taskId, s.taskId))).filter(
            (row) => row.payload.type === "TaskExecutionStarted",
          ),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
