/**
 * Regression: a user answer to an `ask_user` question must NOT be lost when the
 * asking agent's row still reads `idle` but its runtime is disconnected (the
 * window during a runtime reboot before `handleRuntimeSocketClosed` flips the
 * row to `unknown`).
 *
 * Pre-fix: `deliverOrQueueToAgent`'s `idle` branch called `sendToRuntime`, which
 * throws "target runtime not connected"; `answerQuestionCore` swallowed the
 * throw AND had already marked the todo `completed` — so the ask panel vanished
 * while the answer never reached the agent (nothing queued).
 *
 * Post-fix: delivery queues into `pendingAgentInputs` when the runtime is
 * disconnected, and the todo is marked `completed` only after the answer is
 * durably handled. So the answer survives and drains on reconnect.
 */
import { describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { pendingAgentInputs, taskWireframeAttachments, todos } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { mcpAskUser } from "@/server/engine/todo-create";
import { answerQuestionAsUser } from "@/server/engine/todos";
import { createWireframe as createNeutralElements, wireframeCopy } from "@/lib/wireframe/model";
import { createWireframe } from "@/server/engine/wireframes";

// Runtime is disconnected throughout — mirrors the reboot window.
vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => false),
}));

vi.mock("@/server/runtime/commands", async () => {
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
  };
});

beforeAll(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
});

beforeEach(() => {
  vi.clearAllMocks();
});

describe("answerQuestionAsUser — asker idle but runtime disconnected", () => {
  it("rolls back the answer and pending input when a cited wireframe is unavailable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
      const coord = buildMcpSession(s, "coordinator");
      const q = await mcpAskUser(db, coord, {
        user: "testuser",
        questions: [{ content: "Which layout?" }],
      });
      const elements = createNeutralElements();
      const root = elements[0];
      if (!root) throw new Error("wireframe fixture has no root");
      root.name = "Answer draft";
      const draft = await createWireframe({
        db,
        actor: { kind: "human", projectId: s.projectId, userId: s.userId },
        document: wireframeCopy(elements),
        command: { id: crypto.randomUUID(), requestHash: "2".padStart(64, "0") },
        rationale: "Answer rollback fixture",
      });

      await expect(
        answerQuestionAsUser(db, {
          todoId: q.todoId,
          answers: [`${draft.ref}\nunc://${s.projectSlug}/wireframe/2147483647`],
          userWire: "user_testuser",
          userId: s.userId,
          taskId: s.taskId,
        }),
      ).rejects.toThrow("wireframe is unavailable");

      expect((await db.select().from(todos).where(eq(todos.id, q.todoId)))[0]?.completed).toBe(
        false,
      );
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect(
        await db
          .select()
          .from(taskWireframeAttachments)
          .where(eq(taskWireframeAttachments.wireframeId, draft.wireframeId)),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("queues the answer durably instead of dropping it, and still resolves the todo", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-idle-disc",
      });

      // Coordinator is `idle` (asked a question, ended its turn) on a runtime
      // that is NOT connected — the exact reboot-window state.
      const s = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
        coordinatorState: "idle",
      });

      const coord = buildMcpSession(s, "coordinator");
      const q = await mcpAskUser(db, coord, {
        user: "testuser",
        questions: [{ content: "Which option?" }],
      });

      // User submits an answer while the runtime is down. Must not throw.
      await expect(
        answerQuestionAsUser(db, {
          todoId: q.todoId,
          answers: ["option B"],
          userWire: "user_testuser",
          taskId: s.taskId,
        }),
      ).resolves.toEqual({ ok: true, sourceUnavailable: false });

      // Answer durably queued for delivery on reconnect.
      const pending = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
      expect(pending.length).toBe(1);
      expect(pending[0]?.kind).toBe("question_answered");
      expect(pending[0]?.payload).toContain("option B");

      // Todo resolved (only after the answer was durably handled).
      const trows = await db.select().from(todos).where(eq(todos.id, q.todoId));
      expect(trows[0]?.completed).toBe(true);
      expect(trows[0]?.resolution).toBe("option B");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
