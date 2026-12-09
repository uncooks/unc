import { WebSocket } from "ws";
import { forwardProvideAnswersForTests } from "@/server/ui/connection";
import { describe, expect, it, vi, beforeAll, beforeEach } from "vitest";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { eq } from "drizzle-orm";
import { agents, uploads } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

// ——— Mocks ———

const advertisedRuntimeCapabilities = vi.hoisted(() => new Map<string, Set<string>>());

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => false),
}));

vi.mock("@/server/runtime/commands", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
        return acceptRuntimeCommand(...args);
      },
    ),
  };
});

import { isRuntimeConnected } from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { rewriteFreeTextAnswersWithUploads } from "@/server/ui/connection";

// ——— Setup ———

beforeAll(() => {
  process.env.VITEST = "true";
  process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
  process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
});

beforeEach(() => {
  vi.clearAllMocks();
  advertisedRuntimeCapabilities.clear();
});

function testUploadDir(taskId: string): string {
  const runDir = process.env.UNC_TEST_RUN_DIR;
  if (!runDir) throw new Error("UNC_TEST_RUN_DIR is not set by vitest global setup");
  return path.join(runDir, "uploads", taskId);
}

const UPLOAD_ID = "550e8400-e29b-41d4-a716-446655440b00";
const OTHER_PROJECT_UPLOAD_ID = "550e8400-e29b-41d4-a716-446655440b01";

describe("rewriteFreeTextAnswersWithUploads (TUI provideAnswers upload path)", () => {
  it("rewrites upload://id → file://relPath in freeText answers and sends AttachUploads", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-tui-uploads",
      });
      advertisedRuntimeCapabilities.set(runtimeId, new Set([]));

      const s = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      const turnIncarnationId = crypto.randomUUID();
      await db.update(agents).set({ turnIncarnationId }).where(eq(agents.id, s.coordinator.id));

      // Create test file on disk
      const tempDir = testUploadDir(s.taskId);
      const storedPath = path.join(tempDir, "design.png");
      await fsp.mkdir(tempDir, { recursive: true });
      await fsp.writeFile(storedPath, Buffer.from("png image data"));

      await db.insert(uploads).values({
        id: UPLOAD_ID,
        projectId: s.projectId,
        taskId: s.taskId,
        uploadedBy: s.userId,
        filename: "design.png",
        storedPath,
        sizeBytes: 999,
        mimeType: "image/png",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      const answers = [
        { type: "selectOption" as const, option: 2 },
        { type: "freeText" as const, text: `look at [design.png](upload://${UPLOAD_ID})` },
      ];

      const out = await rewriteFreeTextAnswersWithUploads(db, {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        answers,
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: turnIncarnationId,
      });

      // Selectoption preserved
      expect(out[0]).toEqual({ type: "selectOption", option: 2 });
      // Free text is rewritten to use a path relative to the agent's workspace.
      expect(out[1]?.type).toBe("freeText");
      const text = (out[1] as { type: "freeText"; text: string }).text;
      expect(text).toContain(
        `/repos/agents/${String(s.coordinator.id)}/${s.projectSlug}/upload/${String(s.taskNumber)}/${UPLOAD_ID}/design.png`,
      );
      expect(text).not.toContain("upload://");

      // AttachUploads command sent to the agent's runtime
      const attachCalls = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, cmd]) => cmd.type === "AttachUploads");
      expect(attachCalls).toHaveLength(1);
      const attachCmd = attachCalls[0]?.[1];
      if (attachCmd?.type !== "AttachUploads") throw new Error("AttachUploads command missing");
      expect(attachCmd.agentId).toBe(String(s.coordinator.id));
      expect(attachCmd.projectSlug).toBe(s.projectSlug);
      expect(attachCmd.taskNumber).toBe(s.taskNumber);
      expect(attachCmd.files[0]?.uploadId).toBe(UPLOAD_ID);
      expect(attachCmd.files[0]?.filename).toBe("design.png");
      expect(attachCmd.expectedExecutionGeneration).toBe(0);
      expect(attachCmd.expectedSpawnIncarnationId).toBe(turnIncarnationId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns answers unchanged when no freeText carries an upload mention", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });

      const answers = [
        { type: "selectOption" as const, option: 1 },
        { type: "selectOptions" as const, options: [1, 3] },
        { type: "freeText" as const, text: "just typing some text" },
      ];

      const out = await rewriteFreeTextAnswersWithUploads(db, {
        taskId: s.taskId,
        targetAgentId: s.coordinator.id,
        answers,
      });

      // Multi-select answers pass through unchanged (only freeText is rewritten).
      expect(out).toEqual(answers);
      // No runtime command sent
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a freeText mention of another project's upload is neither attached nor rewritten", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // Connected runtime + a real file on disk on purpose: without both, the
      // "no AttachUploads" assertion could pass for an unrelated reason and
      // would not be red against the unscoped lookup.
      const { runtimeId } = await createTestRuntime(db, {
        accountId: "acct-tui-xproj",
      });

      const victim = await scaffoldTask(db, {
        withRuntime: { coordinatorRuntimeId: runtimeId },
        withWorker: false,
      });
      const other = await scaffoldTask(db, { withWorker: false });

      const tempDir = `/tmp/test-repos/tui-xproj-${other.taskId}`;
      const storedPath = path.join(tempDir, "leak.png");
      await fsp.mkdir(tempDir, { recursive: true });
      await fsp.writeFile(storedPath, Buffer.from("other tenant png"));

      await db.insert(uploads).values({
        id: OTHER_PROJECT_UPLOAD_ID,
        projectId: other.projectId,
        taskId: other.taskId,
        uploadedBy: other.userId,
        filename: "leak.png",
        storedPath,
        sizeBytes: 16,
        mimeType: "image/png",
      });

      vi.mocked(isRuntimeConnected).mockReturnValue(true);

      const answers = [
        {
          type: "freeText" as const,
          text: `look at [leak.png](upload://${OTHER_PROJECT_UPLOAD_ID})`,
        },
      ];

      await expect(
        rewriteFreeTextAnswersWithUploads(db, {
          taskId: victim.taskId,
          targetAgentId: victim.coordinator.id,
          answers,
        }),
      ).rejects.toThrow("Cannot attach 1 referenced upload(s)");
      const attachCalls = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.filter(([, cmd]) => cmd.type === "AttachUploads");
      expect(attachCalls).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("ProvideAnswers failure response", () => {
  it("sends a safe acknowledgement when the attachment transaction fails", async () => {
    const failure = new Error("Failed query: private-marker params: secret-value /srv/schema.ts");
    const send = vi.fn();
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await forwardProvideAnswersForTests(
        { transaction: () => Promise.reject(failure) } as never,
        { readyState: WebSocket.OPEN, send } as never,
        { taskId: "test-task" } as never,
        "user",
        "request-1",
        [],
      );
      expect(send).toHaveBeenCalledTimes(1);
      const wire = String(send.mock.calls[0]?.[0]);
      expect(wire).toContain("Internal server error");
      expect(wire).toContain("request-1");
      expect(wire).not.toContain("private-marker");
      expect(log.mock.calls[0]).toContain(failure);
    } finally {
      log.mockRestore();
    }
  });
});
