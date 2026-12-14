import { seedTaskOwners } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { events, pendingAgentInputs, tasks } from "@/server/db/schema";
import { appendTaskEvent } from "@/server/engine/events";
import { mapUiEventWiresToTranscriptEvents } from "@/lib/chat-transcript-projection";
import { uiEventWireFromRow } from "@/server/ui/event-wire";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { readTaskStatus } from "../helpers/task-lifecycle";

beforeEach(() => {
  process.env.VITEST = "true";
});

type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

function buildCtx(db: Awaited<ReturnType<typeof createTestDatabase>>["db"], s: Scaffold) {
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

async function appendUserChat(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  s: Scaffold,
  text: string,
): Promise<string> {
  const ev = await appendTaskEvent(db, {
    taskId: s.taskId,
    agentId: null,
    eventType: "UserChat",
    source: "user",
    payload: { type: "UserChat", userId: s.userId, text },
  });
  if (!ev) throw new Error("failed to append UserChat");
  return ev.id;
}

describe("cancelPendingChatInput", () => {
  it("deletes the queued pending row, appends UserChatCancelled, and hides the bubble", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const chatEventId = await appendUserChat(db, s, "continue");

      // Simulate the queued pending row (coord wasn't idle at send-time).
      await db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "continue",
        kind: "review_notice",
        refId: null,
        triggeringEventId: chatEventId,
      });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const res = await caller.cancelPendingChatInput({
        projectId: s.projectId,
        taskId: s.taskId,
        eventId: chatEventId,
      });
      expect(res).toEqual({ ok: true, alreadyDelivered: false });

      // Pending row gone.
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, s.taskId),
            eq(pendingAgentInputs.triggeringEventId, chatEventId),
          ),
        );
      expect(pending).toHaveLength(0);

      // Cancellation event appended with the right payload.
      const evRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const cancelled = evRows.filter((e) => e.eventType === "UserChatCancelled");
      expect(cancelled).toHaveLength(1);
      const payload = cancelled[0]?.payload as {
        type: string;
        userId: string;
        triggeringEventId: string;
      };
      expect(payload.type).toBe("UserChatCancelled");
      expect(payload.userId).toBe(s.userId);
      expect(payload.triggeringEventId).toBe(chatEventId);

      // Transcript mapper filters the cancelled UserChat row.
      const wires = evRows
        .filter((row) => row.lifecycleSubjectKind === null)
        .map((row) => uiEventWireFromRow(row));
      const transcript = mapUiEventWiresToTranscriptEvents(wires);
      const userRows = transcript.filter((t) => t.kind === "user");
      expect(userRows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still cancels an undelivered chat with no pending row and hides the bubble", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const chatEventId = await appendUserChat(db, s, "continue");

      // No pendingAgentInputs row and no consumption evidence.

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      const res = await caller.cancelPendingChatInput({
        projectId: s.projectId,
        taskId: s.taskId,
        eventId: chatEventId,
      });
      expect(res).toEqual({ ok: true, alreadyDelivered: false });

      const evRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const cancelled = evRows.filter((e) => e.eventType === "UserChatCancelled");
      expect(cancelled).toHaveLength(1);

      // Bubble hidden — nothing proves the message reached an agent.
      const wires = evRows
        .filter((row) => row.lifecycleSubjectKind === null)
        .map((row) => uiEventWireFromRow(row));
      const transcript = mapUiEventWiresToTranscriptEvents(wires);
      const userRows = transcript.filter((t) => t.kind === "user");
      expect(userRows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps a chat consumed before the discard: no cancellation, bubble stays delivered", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const chatEventId = await appendUserChat(db, s, "raced");
      await appendTaskEvent(db, {
        taskId: s.taskId,
        agentId: s.coordinator.id,
        eventType: "InputSent",
        source: "runtime",
        payload: {
          type: "InputSent",
          agentId: String(s.coordinator.id),
          text: "raced",
          timestamp: new Date().toISOString(),
          triggeringEventId: chatEventId,
        },
      });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.cancelPendingChatInput({
          projectId: s.projectId,
          taskId: s.taskId,
          eventId: chatEventId,
        }),
      ).resolves.toEqual({ ok: true, alreadyDelivered: true });

      const evRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(evRows.filter((e) => e.eventType === "UserChatCancelled")).toHaveLength(0);
      const transcript = mapUiEventWiresToTranscriptEvents(
        evRows.filter((row) => row.lifecycleSubjectKind === null).map(uiEventWireFromRow),
      );
      const userRows = transcript.filter((t) => t.kind === "user");
      expect(userRows).toHaveLength(1);
      expect(userRows[0]).toMatchObject({ id: chatEventId, pending: false });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("discards a claimed input whose runtime consumption remains unconfirmed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const chatEventId = await appendUserChat(db, s, "already accepted");
      const rowId = ulid();
      await db.insert(pendingAgentInputs).values({
        id: rowId,
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        payload: "already accepted",
        kind: "review_notice",
        triggeringEventId: chatEventId,
        dispatchClaimedAt: new Date(),
        deliveryAttemptId: "00000000-0000-4000-8000-000000000812",
        sentSpawnIncarnationId: "00000000-0000-4000-8000-000000000811",
      });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.cancelPendingChatInput({
          projectId: s.projectId,
          taskId: s.taskId,
          eventId: chatEventId,
        }),
      ).resolves.toEqual({ ok: true, alreadyDelivered: false });

      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, rowId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects when the eventId belongs to a different task on the same project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });

      // Create a sibling task in the same project to avoid the
      // scaffoldTask account-slug collision (the helper derives a slug from
      // ULID high bits which only roll over after ~17 minutes).
      const otherTaskId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: otherTaskId,
          projectId: s.projectId,
          number: 2,
          workflowId: s.workflowId,
          slug: "task-2",
          title: "d",
          content: "d",
          requirePlanApproval: false,
          createdBy: s.userId,
        }),
      );
      await seedTaskOwners(db);

      // UserChat appended on the sibling task.
      const otherEv = await appendTaskEvent(db, {
        taskId: otherTaskId,
        agentId: null,
        eventType: "UserChat",
        source: "user",
        payload: { type: "UserChat", userId: s.userId, text: "hello" },
      });
      if (!otherEv) throw new Error("failed to append UserChat on sibling task");

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.cancelPendingChatInput({
          projectId: s.projectId,
          taskId: s.taskId,
          eventId: otherEv.id,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });

      // Nothing appended on the primary task.
      const evRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const cancelled = evRows.filter((e) => e.eventType === "UserChatCancelled");
      expect(cancelled).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects when the eventId does not exist at all", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.cancelPendingChatInput({
          projectId: s.projectId,
          taskId: s.taskId,
          eventId: ulid(),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects when the eventId refers to a non-UserChat event row", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });

      // Append a non-UserChat event and try to cancel it.
      const ev = await appendTaskEvent(db, {
        taskId: s.taskId,
        agentId: null,
        eventType: "SystemAutoReview",
        source: "system",
        payload: { type: "SystemAutoReview" },
      });
      if (!ev) throw new Error("failed to append SystemAutoReview");

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.cancelPendingChatInput({
          projectId: s.projectId,
          taskId: s.taskId,
          eventId: ev.id,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("hides only the cancelled bubble — other UserChat messages remain visible", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const chat1 = await appendUserChat(db, s, "first message");
      const chat2 = await appendUserChat(db, s, "second message");

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await caller.cancelPendingChatInput({
        projectId: s.projectId,
        taskId: s.taskId,
        eventId: chat2,
      });

      const evRows = await db.select().from(events).where(eq(events.taskId, s.taskId));
      const wires = evRows
        .filter((row) => row.lifecycleSubjectKind === null)
        .map((row) => uiEventWireFromRow(row));
      const transcript = mapUiEventWiresToTranscriptEvents(wires);
      const userRows = transcript.filter((t) => t.kind === "user");
      expect(userRows).toHaveLength(1);
      expect(userRows[0]?.id).toBe(chat1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves the cancellation-induced task UI signal (taskChanged)", async () => {
    // Smoke test: the eventToUserSignals case is wired and doesn't throw on dispatch.
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const chatEventId = await appendUserChat(db, s, "msg");

      const caller = taskOrchestrationRouter.createCaller(buildCtx(db, s));
      await expect(
        caller.cancelPendingChatInput({
          projectId: s.projectId,
          taskId: s.taskId,
          eventId: chatEventId,
        }),
      ).resolves.toEqual({ ok: true, alreadyDelivered: false });

      // Task row is untouched (cancel is a journal action, not a status flip).
      const taskRows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(await readTaskStatus(db, taskRows[0]?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
