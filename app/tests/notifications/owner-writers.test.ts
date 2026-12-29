import { mcpSubmitPlan } from "@/server/engine/plan";
import { resolveTaskState } from "@/server/task-state/resolve";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plans, tasks, todos, userNotifications } from "@/server/db/schema";
import { recoverPlanGateAfterValidatorLoss } from "@/server/engine/auto-validation";
import { closeExactTodoOwner } from "@/server/engine/validation-rounds";
import { mcpAskUser } from "@/server/engine/todo-create";
import {
  answerQuestionAsUser,
  dismissQuestionAsUser,
  runBrowserQuestionAction,
} from "@/server/engine/todos";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { applyTaskOwnerMutations } from "@/server/task-state/owner-mutations";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import * as notifications from "@/server/notifications/notifications";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import {
  expectProducedNotification,
  notificationRow,
  raiseTestNotification,
  subscribeTestNotifications,
} from "../helpers/notifications";
import { must } from "../helpers/assert";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});
async function pendingPlan() {
  const f = await scaffoldTask(db, {
    taskStatus: "planning",
    withWorker: false,
    requirePlanApproval: true,
    coordinatorState: "unknown",
  });
  const planId = ulid();
  await installExactCurrentPlanSnapshot(db, { taskId: f.taskId, planId, content: "Plan" });
  const plan = must((await db.select().from(plans).where(eq(plans.id, planId)))[0], "pending plan");
  return { f, plan };
}

describe("producer matrix: auto-validation validator loss", () => {
  it.each([false, true])("raises the exact pending plan card, fenced=%s", async (fenced) => {
    const { f, plan } = await pendingPlan();
    await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, f.taskId));
    const authority: SessionAuthority = {
      runtimeId: "test-runtime",
      connectionId: "test-session",
      activeConnectionSeq: 1,
      assertHeld: () => Promise.resolve(),
      runFenced: (connection, fn) => connection.transaction((tx) => fn(tx)),
    };
    await recoverPlanGateAfterValidatorLoss(db, f.taskId, fenced ? authority : undefined);
    await expectProducedNotification(db, f, "planApproval", `plan:${plan.id}`);
  });
  it("effort off and rejected plan gates produce no card", async () => {
    const { f, plan } = await pendingPlan();
    await recoverPlanGateAfterValidatorLoss(db, f.taskId);
    expect(await db.select().from(userNotifications)).toEqual([]);
    await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, f.taskId));
    await db.update(plans).set({ approvalStatus: "rejected" }).where(eq(plans.id, plan.id));
    await recoverPlanGateAfterValidatorLoss(db, f.taskId);
    expect(await db.select().from(userNotifications)).toEqual([]);
  });
  it("owner transaction rollback discards the producer row and snapshot", async () => {
    const { f } = await pendingPlan();
    await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, f.taskId));
    const publish = vi
      .spyOn(notifications, "publishNotificationSnapshots")
      .mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const authority: SessionAuthority = {
      runtimeId: "test-runtime",
      connectionId: "test-session",
      activeConnectionSeq: 1,
      assertHeld: () => Promise.resolve(),
      runFenced: (connection, fn) =>
        connection.transaction(async (tx) => {
          await fn(tx);
          expect(await tx.select().from(userNotifications)).toHaveLength(1);
          throw new Error("owner rollback");
        }),
    };
    await recoverPlanGateAfterValidatorLoss(db, f.taskId, authority);
    expect(await db.select().from(userNotifications)).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("resolve-writer matrix", () => {
  it("terminal closure application resolves an open user question", async () => {
    const f = await scaffoldTask(db, { withWorker: false, coordinatorState: "unknown" });
    const asked = await mcpAskUser(db, buildMcpSession(f, "coordinator"), {
      user: "testuser",
      questions: [{ content: "Ship?" }],
    });
    const card = await expectProducedNotification(db, f, "question", `todo:${asked.todoId}`);
    const subscriber = subscribeTestNotifications(f);
    try {
      await claimTaskCloseTransition(db, f.taskId, {
        status: "failed",
        cause: "other",
        commandId: ulid(),
        ingress: "scheduler",
        eagerDevNotification: false,
      });
      expect((await notificationRow(db, card.id)).state).toBe("resolved");
      for (const frames of subscriber.clients)
        expect(
          frames.some(
            (frame) =>
              frame.accountId === f.accountId && frame.cards.every((row) => row.id !== card.id),
          ),
        ).toBe(true);
      expect((await db.select().from(todos).where(eq(todos.id, asked.todoId)))[0]?.completed).toBe(
        true,
      );
    } finally {
      subscriber.close();
    }
  });

  it("todo completion cannot resolve a card overwritten by a newer plan subject", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const asked = await mcpAskUser(db, buildMcpSession(f, "coordinator"), {
      user: "testuser",
      questions: [{ content: "Ship?" }],
    });
    const card = await raiseTestNotification(db, f, {
      category: "planApproval",
      subjectRef: "plan:newer-owner",
    });
    await notifications.withNotificationPublicationTransaction(db, async (tx) => {
      const task = must(
        (await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update"))[0],
        "task",
      );
      await applyTaskOwnerMutations(tx, task, [
        {
          ownerKind: "todo",
          ownerId: asked.todoId,
          expected: { completed: false },
          changes: { completed: true, completedAt: new Date(), resolution: "done" },
        },
      ]);
    });
    expect((await notificationRow(db, card.id)).state).toBe("pending");
    expect((await notificationRow(db, card.id)).subjectRef).toBe("plan:newer-owner");
  });

  it.each([
    "owner-mutations todo completion",
    "validation-rounds closeExactTodoOwner",
    "todos superseded closure",
    "todos browser completion",
    "todos browser dismiss",
  ] as const)("%s resolves only its current subject", async (writer) => {
    const f = await scaffoldTask(db, {
      withWorker: false,
      coordinatorState: "unknown",
      requirePlanApproval: writer === "todos superseded closure" ? true : undefined,
      taskStatus: writer === "todos superseded closure" ? "planning" : undefined,
    });
    const asked = await mcpAskUser(db, buildMcpSession(f, "coordinator"), {
      user: "testuser",
      questions: [{ content: "Ship?" }],
    });
    const card = await expectProducedNotification(db, f, "question", `todo:${asked.todoId}`);
    const question = must(
      (await db.select().from(todos).where(eq(todos.id, asked.todoId)))[0],
      "question",
    );
    if (
      writer === "owner-mutations todo completion" ||
      writer === "validation-rounds closeExactTodoOwner"
    ) {
      await notifications.withNotificationPublicationTransaction(db, async (tx) => {
        const task = must(
          (await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update"))[0],
          "task",
        );
        if (writer === "owner-mutations todo completion") {
          await applyTaskOwnerMutations(tx, task, [
            {
              ownerKind: "todo",
              ownerId: question.id,
              expected: { completed: false },
              changes: { completed: true, completedAt: new Date(), resolution: "done" },
            },
          ]);
        } else {
          await closeExactTodoOwner(tx, f.taskId, {
            todoId: question.id,
            expectedCompletedAt: question.completedAt,
            expectedResolution: question.resolution,
            completedAt: new Date(),
            resolution: "done",
          });
        }
      });
    } else if (writer === "todos superseded closure") {
      await mcpSubmitPlan(db, buildMcpSession(f, "coordinator"), "Plan superseding question");
    } else {
      const actionKind =
        writer === "todos browser completion" ? "answer_question" : "dismiss_question";
      const state = await resolveTaskState(db, f.taskId);
      const action = must(
        state?.availableActions.find(
          (candidate) => candidate.kind === actionKind && candidate.ownerId === question.id,
        ),
        "question action",
      );
      const command = { commandId: ulid(), action };
      await runBrowserQuestionAction(
        db,
        { taskId: f.taskId, todoSeq: question.seq, command },
        (guard) => {
          const opts = {
            taskId: f.taskId,
            todoId: question.id,
            userId: f.userId,
            userWire: "user_testuser",
            browserAction: { ...guard, command },
          };
          return writer === "todos browser completion"
            ? answerQuestionAsUser(db, { ...opts, answers: ["yes"] })
            : dismissQuestionAsUser(db, { ...opts, message: "dismiss" });
        },
      );
    }
    expect((await notificationRow(db, card.id)).state).toBe("resolved");
    expect((await db.select().from(todos).where(eq(todos.id, question.id)))[0]?.completed).toBe(
      true,
    );
  });

  it.each([
    "owner-mutations approve",
    "owner-mutations reject",
    "owner-mutations supersede",
    "owner-mutations exact approve",
  ] as const)("%s resolves its plan card", async (writer) => {
    const { f, plan } = await pendingPlan();
    const card = await raiseTestNotification(db, f, {
      category: "planApproval",
      subjectRef: `plan:${plan.id}`,
    });
    await notifications.withNotificationPublicationTransaction(db, async (tx) => {
      const task = must(
        (await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update"))[0],
        "task",
      );
      if (writer === "owner-mutations exact approve")
        await applyTaskOwnerMutations(tx, task, [
          {
            ownerKind: "plan",
            ownerId: plan.id,
            expected: { approvalStatus: "pending", updatedAt: plan.updatedAt },
            changes: { approvalStatus: "approved", updatedAt: new Date() },
          },
        ]);
      else
        await applyTaskOwnerMutations(tx, task, [
          {
            ownerKind: "plan",
            ownerId: plan.id,
            expected: { approvalStatus: "pending" },
            changes:
              writer === "owner-mutations supersede"
                ? { isCurrent: false }
                : {
                    approvalStatus: writer === "owner-mutations approve" ? "approved" : "rejected",
                  },
          },
        ]);
    });
    expect((await notificationRow(db, card.id)).state).toBe("resolved");
  });

  it("plan-cycle approved snapshot resolves the exact installed plan subject", async () => {
    const f = await scaffoldTask(db, { taskStatus: "planning", withWorker: false });
    const planId = ulid();
    const card = await raiseTestNotification(db, f, {
      category: "planApproval",
      subjectRef: `plan:${planId}`,
    });
    await installExactCurrentPlanSnapshot(db, {
      taskId: f.taskId,
      planId,
      content: "Plan",
      approvalStatus: "approved",
    });
    expect((await notificationRow(db, card.id)).state).toBe("resolved");
  });

  it("failed exact-owner CAS and owner transaction rollback preserve the pending card", async () => {
    const { f, plan } = await pendingPlan();
    const card = await raiseTestNotification(db, f, {
      category: "planApproval",
      subjectRef: `plan:${plan.id}`,
    });
    const attempt = (rollback: boolean) =>
      notifications.withNotificationPublicationTransaction(db, async (tx) => {
        const task = must(
          (await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update"))[0],
          "task",
        );
        await applyTaskOwnerMutations(tx, task, [
          {
            ownerKind: "plan",
            ownerId: plan.id,
            expected: {
              approvalStatus: "pending",
              updatedAt: rollback ? plan.updatedAt : new Date(0),
            },
            changes: { approvalStatus: "approved", updatedAt: new Date() },
          },
        ]);
        if (rollback) throw new Error("resolve rollback");
      });
    await expect(attempt(false)).rejects.toThrow("changed");
    await expect(attempt(true)).rejects.toThrow("resolve rollback");
    expect((await notificationRow(db, card.id)).state).toBe("pending");
    expect((await db.select().from(plans).where(eq(plans.id, plan.id)))[0]?.approvalStatus).toBe(
      "pending",
    );
  });
});
