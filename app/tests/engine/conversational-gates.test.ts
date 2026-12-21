import { scaffoldLinkedCollabChild } from "../helpers/dev-task";
import { closeConversationAsMember } from "@/server/engine/conversation-close";
import { updateTaskPolicy } from "../helpers/fixtures";
import { signalEnvelope, TEST_CONNECTION_ID } from "../helpers/runtime-signal";
/** Conversation policy suppresses automatic assessment and review notifications. */
import { describe, expect, it, beforeEach } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { agents, artifacts, events, taskResults, taskStates, tasks } from "@/server/db/schema";
import { acceptResultAttempt } from "@/server/engine/results/review";
import { handleTaskQuiescence } from "@/server/engine/review";

import { maybeNotifyTaskReview } from "@/server/engine/review-notify";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import type { ScaffoldResult } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { readTaskStatus } from "../helpers/task-lifecycle";

beforeEach(() => {
  resetRuntimeConnectionsForTests();
});

const NOW = new Date("2026-06-15T12:00:00Z");
/** Comfortably past `REVIEW_RELEASE_GRACE_MS`, so the no-CI dwell never holds a control back. */
const LONG_AGO = new Date(NOW.getTime() - 10 * 60_000);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function must<T>(v: T | undefined): T {
  if (v === undefined) throw new Error("expected a row, got none");
  return v;
}

async function connectAndHandshake(
  port: number,
  runtimeId: string,
  apiKey: string,
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    const text =
      typeof raw === "string"
        ? raw
        : Buffer.isBuffer(raw)
          ? raw.toString("utf8")
          : Buffer.from(raw as ArrayBuffer).toString("utf8");
    try {
      const parsed = JSON.parse(text) as { kind?: string; commandId?: string };
      if (parsed.kind === "command" && parsed.commandId) {
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: parsed.commandId,
            accepted: true,
          }),
        );
      }
    } catch {
      /* ignore */
    }
  });
  ws.send(
    JSON.stringify(
      signalEnvelope({
        connectionId: TEST_CONNECTION_ID,
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId,
        apiKey,
        version: "test",
        availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
      }),
    ),
  );
  await delay(50);
  return ws;
}

function closeWs(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    ws.once("close", () => {
      resolve();
    });
    ws.terminate();
  });
}

function sendIdle(ws: WebSocket, agentId: number): void {
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "AgentStateChanged",
        agentId: String(agentId),
        state: { newState: "idle" },
      }),
    ),
  );
}

async function taskStatus(db: TestDb, taskId: string): Promise<string | undefined> {
  return await readTaskStatus(
    db,
    (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0]?.id,
  );
}

async function eventTypes(db: TestDb, taskId: string): Promise<string[]> {
  const rows = await db.select().from(events).where(eq(events.taskId, taskId));
  return rows.map((e) => e.eventType);
}

/** SystemInput nudge kinds recorded on the task (finish_task_nudge, run_dev_server_nudge, …). */
async function nudgeKinds(db: TestDb, taskId: string): Promise<string[]> {
  const rows = await db.select().from(events).where(eq(events.taskId, taskId));
  return rows
    .map((e) => e.payload as { type?: string; kind?: string })
    .filter((p) => p.type === "SystemInput")
    .map((p) => p.kind ?? "");
}

/** Mark the scaffolded task conversational (the axis is what every gate reads). */
async function makeConversational(db: TestDb, s: ScaffoldResult): Promise<void> {
  await updateTaskPolicy(db, s.taskId, {
    kind: "collab",
    deliveryCode: "not_required",
    resultRequirement: "optional",
    origin: "channel",
  });
}

describe("suppression 1 — the quiescence running→review flip", () => {
  it("a conversational task stays `running` across repeated coordinator idles", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | null = null;
    const origVitest = process.env.VITEST;
    try {
      process.env.VITEST = "";
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      await makeConversational(db, s);
      await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, s.taskId));
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
      ws = await connectAndHandshake(port, runtimeId, apiKey);

      // Three idles — a conversation goes idle after every single reply.
      for (let i = 0; i < 3; i++) {
        sendIdle(ws, s.coordinator.id);
        await handleTaskQuiescence(db, s.taskId);
        await delay(150);
      }

      expect(await taskStatus(db, s.taskId)).toBe("running");
      const types = await eventTypes(db, s.taskId);
      expect(types).not.toContain("SystemAutoReview");
      expect(types).not.toContain("AgentDreamingStarted");
      // Every nudge on this path is COUNTED by the loop circuit breaker: one per
      // reply would error the coordinator after ~15 ordinary turns.
      expect(await nudgeKinds(db, s.taskId)).toHaveLength(0);
    } finally {
      process.env.VITEST = origVitest;
      if (ws) await closeWs(ws);
      await close();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("suppression 3 — maybeNotifyTaskReview", () => {
  /** Unqueued task in `review` with no CI data and its dwell long elapsed. */
  async function setupReviewTask(db: TestDb): Promise<ScaffoldResult> {
    const s = await scaffoldTask(db, {
      repository: false,
      withWorker: false,
      coordinatorState: "idle",
    });
    await db
      .update(taskStates)
      .set({
        phase: "assess",
        assessMode: "deliverable",
        phaseChangedAt: LONG_AGO,
      })
      .where(eq(taskStates.taskId, s.taskId));
    await db.insert(events).values({
      id: ulid(),
      taskId: s.taskId,
      agentId: null,
      eventType: "SystemAutoReview",
      source: "system",
      payload: { type: "SystemAutoReview" },
      createdAt: LONG_AGO,
    });
    return s;
  }

  it("does NOT notify for a conversational task (and burns the claim so the scheduler stops re-selecting it)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setupReviewTask(db);
      await makeConversational(db, s);

      const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

      expect(notified).toBe(false);
      const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]);
      expect(task.ciGreenNotifiedAt).toEqual(NOW);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("control: the same FINITE task in review IS notified", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setupReviewTask(db);

      const notified = await maybeNotifyTaskReview(db, s.taskId, NOW);

      expect(notified).toBe(true);
      const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]);
      expect(task.ciGreenNotifiedAt).toEqual(NOW);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT fire the run-dev-server nudge for a conversational task, but does for a finite one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // conversational — the silent claim carries no nudge
      const conv = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      await makeConversational(db, conv);
      await db.update(tasks).set({ runDevServer: true }).where(eq(tasks.id, conv.taskId));
      await db
        .update(taskStates)
        .set({
          phase: "assess",
          assessMode: "deliverable",
          phaseChangedAt: LONG_AGO,
        })
        .where(eq(taskStates.taskId, conv.taskId));
      await db.insert(events).values({
        id: ulid(),
        taskId: conv.taskId,
        agentId: null,
        eventType: "SystemAutoReview",
        source: "system",
        payload: { type: "SystemAutoReview" },
        createdAt: LONG_AGO,
      });
      const { runtimeId } = await createTestRuntime(db, { accountId: conv.accountId });
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, conv.coordinator.id));

      await maybeNotifyTaskReview(db, conv.taskId, NOW);
      expect(await nudgeKinds(db, conv.taskId)).not.toContain("run_dev_server_nudge");

      // finite control on the same runtime — nudged
      const fin = await scaffoldTask(db, {
        repository: false,
        withWorker: false,
        coordinatorState: "idle",
        accountId: conv.accountId,
        userId: conv.userId,
      });
      await updateTaskPolicy(db, fin.taskId, {
        runDevServer: true,
        deliveryCode: "required",
        remoteId: null,
      });
      await db
        .update(taskStates)
        .set({ phase: "execute", planGate: "none" })
        .where(eq(taskStates.taskId, fin.taskId));
      await seedSubmittedResult(db, fin.taskId, "finite deliverable");
      await db
        .update(taskStates)
        .set({ phaseChangedAt: LONG_AGO })
        .where(eq(taskStates.taskId, fin.taskId));
      await db.update(agents).set({ runtimeId }).where(eq(agents.id, fin.coordinator.id));

      // The winning review claim commits the preview reminder in its transaction.
      expect(await maybeNotifyTaskReview(db, fin.taskId, NOW)).toBe(true);
      expect(await nudgeKinds(db, fin.taskId)).toContain("run_dev_server_nudge");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("regression: a CI-failing finite task is still held back", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await setupReviewTask(db);
      await db.insert(artifacts).values({
        seq: 1,
        id: ulid(),
        taskId: s.taskId,
        agentId: s.coordinator.id,
        type: "pr",
        title: "PR",
        prNumber: 1,
        refData: { ci_build: "failure" },
        createdAt: NOW,
      });

      expect(await maybeNotifyTaskReview(db, s.taskId, NOW)).toBe(false);
      const task = must((await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0]);
      expect(task.ciGreenNotifiedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("collab member-close child gate", () => {
  it("refuses member closure while a linked child remains open", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldLinkedCollabChild(db);
      await expect(
        closeConversationAsMember(db, {
          taskId: f.parent.taskId,
          projectId: f.parent.projectId,
          userId: f.parent.userId,
          commandId: "collab:member-close",
          action: { kind: "close_conversation", ownerKind: "task", ownerId: null },
        }),
      ).rejects.toThrow("open children");
      expect(await readTaskStatus(db, f.parent.taskId)).toBe("running");
      expect(await readTaskStatus(db, f.child.taskId)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses Accept and close while a linked child remains open and leaves the Result open", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldLinkedCollabChild(db);
      const submitted = await seedSubmittedResult(db, f.parent.taskId, "Collab checkpoint");
      await expect(
        acceptResultAttempt(db, {
          taskId: f.parent.taskId,
          resultId: submitted.resultId,
          attemptId: submitted.attemptId,
          actor: { kind: "user", id: f.parent.userId },
          decision: "accept",
          commandId: "collab:accept-close",
          closeTask: true,
        }),
      ).rejects.toThrow("open children");
      expect(await readTaskStatus(db, f.parent.taskId)).toBe("review");
      const [result] = await db
        .select({ state: taskResults.state })
        .from(taskResults)
        .where(eq(taskResults.id, submitted.resultId));
      expect(result?.state).toBe("open");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
