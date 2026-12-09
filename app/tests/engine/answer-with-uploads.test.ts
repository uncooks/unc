import { describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { eq } from "drizzle-orm";
import { agents, todos, uploads } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { mcpAskUser } from "@/server/engine/todo-create";
import { answerQuestionAsUser } from "@/server/engine/todos";

// ——— Mocks ———
//
// We mock `isRuntimeConnected` so we can flip the runtime "connected" without
// running a real WebSocket server, and mock `sendRuntimeCommand` so we can
// assert AttachUploads is sent without needing a runtime to receive it.

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, { isRuntimeConnected: vi.fn(() => false) });
});

vi.mock("@/server/runtime/commands", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand),
    attachUploadsCommand: vi.fn(actual.attachUploadsCommand),
  };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";

// ——— Setup ———

beforeAll(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
});

beforeEach(() => {
  vi.clearAllMocks();
});

// ——— Helpers ———

function testUploadDir(taskId: string): string {
  const runDir = process.env.UNC_TEST_RUN_DIR;
  if (!runDir) throw new Error("UNC_TEST_RUN_DIR is not set by vitest global setup");
  return path.join(runDir, "uploads", taskId);
}

const UPLOAD_ID = "550e8400-e29b-41d4-a716-446655440aaa";

// ——— Tests ———

describe("answerQuestionAsUser with uploads", () => {
  it("rewrites upload:// → file:// in the delivered answer and sends AttachUploads", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-answer-uploads",
      });

      // Coordinator is idle, awaiting the ask_user answer — the realistic state
      // when a user submits an answer. deliverOrQueueToAgent then sends the
      // (upload-rewritten) payload straight to the runtime as a SendInput.
      const s = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
        coordinatorState: "idle",
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 0,
          turnIncarnationId: "00000000-0000-4000-8000-000000000081",
        })
        .where(eq(agents.id, s.coordinator.id));

      // Coord asks the user a question
      const coord = buildMcpSession(s, "coordinator");
      const q = await mcpAskUser(db, coord, {
        user: "testuser",
        questions: [{ content: "Attach the spec please" }],
      });

      // Create test file on disk
      const tempDir = testUploadDir(s.taskId);
      const storedPath = path.join(tempDir, "spec.pdf");
      await fsp.mkdir(tempDir, { recursive: true });
      await fsp.writeFile(storedPath, Buffer.from("pdf spec content"));

      // User uploads a file under the task scope
      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "spec.pdf",
        storedPath,
        sizeBytes: 1234,
        mimeType: "application/pdf",
      });

      // Pretend the coordinator's runtime is connected so AttachUploads fires
      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      // User submits the answer including an upload-mention markdown link
      await answerQuestionAsUser(db, {
        todoId: q.todoId,
        answers: [`Here is the spec [spec.pdf](upload://${UPLOAD_ID})`],
        userWire: "user_testuser",
        taskId: s.taskId,
      });

      // AttachUploads command sent to the coordinator's runtime
      expect(sendRuntimeCommand).toHaveBeenCalled();
      const attachCall = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.find(([, cmd]) => cmd.type === "AttachUploads");
      expect(attachCall).toBeDefined();
      const attachCmd = attachCall?.[1];
      if (attachCmd?.type !== "AttachUploads") throw new Error("AttachUploads command missing");
      expect(attachCmd.agentId).toBe(String(s.coordinator.id));
      expect(attachCmd.projectSlug).toBe(s.projectSlug);
      expect(attachCmd.taskNumber).toBe(s.taskNumber);
      expect(attachCmd.files).toHaveLength(1);
      expect(attachCmd.files[0]?.uploadId).toBe(UPLOAD_ID);
      expect(attachCmd.files[0]?.filename).toBe("spec.pdf");

      // Todo marked completed; resolution carries the original (unrewritten)
      // answer text — only the runtime-bound payload is rewritten.
      const trows = await db.select().from(todos).where(eq(todos.id, q.todoId));
      expect(trows[0]?.completed).toBe(true);
      expect(trows[0]?.resolution).toContain("upload://");

      // The actual delivery payload is sent via deliverOrQueueToAgent — when
      // the runtime is connected and accepts the input, the command becomes a
      // SendInput. Find that command in the mock call list and verify the
      // The upload mention is rewritten to a relative workspace path.
      const sendInputCall = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.find(([, cmd]) => cmd.type === "SendInput");
      expect(sendInputCall).toBeDefined();
      const sendCmd = sendInputCall?.[1];
      if (sendCmd?.type !== "SendInput") throw new Error("SendInput command missing");
      expect(sendCmd.text).toContain(
        `/repos/agents/${String(s.coordinator.id)}/${s.projectSlug}/upload/${String(s.taskNumber)}/${UPLOAD_ID}/spec.pdf`,
      );
      expect(sendCmd.text).not.toContain("upload://");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("answers without upload mentions deliver unchanged (no AttachUploads)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-no-uploads",
      });

      const s = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 0,
          turnIncarnationId: "00000000-0000-4000-8000-000000000082",
        })
        .where(eq(agents.id, s.coordinator.id));

      const coord = buildMcpSession(s, "coordinator");
      const q = await mcpAskUser(db, coord, {
        user: "testuser",
        questions: [{ content: "decide" }],
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      await answerQuestionAsUser(db, {
        todoId: q.todoId,
        answers: ["go with A"],
        userWire: "user_testuser",
        taskId: s.taskId,
      });

      // No AttachUploads at all (payload had no upload IDs)
      const attachCalls = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, cmd]) => cmd.type === "AttachUploads");
      expect(attachCalls).toHaveLength(0);

      // Todo completed normally
      const trows = await db.select().from(todos).where(eq(todos.id, q.todoId));
      expect(trows[0]?.completed).toBe(true);
      expect(trows[0]?.resolution).toBe("go with A");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
