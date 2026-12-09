import { withRuntimeMcpIoMutationPhases } from "@/server/mcp/mutation-authority";
import type { TimerArgs } from "../helpers/timer-args";
import {
  CommandAckLostError,
  CommandAckTimeoutError,
  CommandNotDispatchedError,
  CommandPayloadTooLargeError,
} from "@/server/runtime/command-errors";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import { completionTestReplicas } from "../helpers/replica";
import { completionStore, setCompletionStoreForTests } from "@/server/replica/completions";
import { buffer } from "node:stream/consumers";
import { resolveArtifactBlob } from "@/server/engine/artifact-file";
import { setFileStorageForTests } from "@/server/storage";
import { resetServerEnvCache } from "@/env/server";
import os from "node:os";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import {
  TEST_SPAWN_INCARNATION_ID,
  testSignalContext,
  testCompletionAuthority,
} from "../helpers/runtime-signal";
import { describe, expect, it, beforeEach, vi } from "vitest";
import * as path from "node:path";
import * as fsp from "node:fs/promises";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { agents, artifacts, accounts, runtimes } from "@/server/db/schema";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { CommandAckRejectedError } from "@/server/runtime/commands";
import {
  pendingDevServerWaiterCount,
  createDevServerWaiter,
  completeDevServerRequest,
  reserveDevServerRequest,
  waitForDevServer,
  DevServerStartFailedError,
  DevServerStartTimeoutError,
} from "@/server/runtime/dev-server-waiter";

// Mock sendRuntimeCommand to allow tests to simulate failures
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

// Mock isRuntimeConnected to always return true for waiter cleanup tests
vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
  };
});

beforeEach(() => {
  setCompletionStoreForTests(undefined);
  setFileStorageForTests("local", null);
  process.env.VITEST = "true";
  vi.clearAllMocks();
});

interface McpTextContent {
  type: string;
  text: string;
}

interface McpToolResponse {
  result?: { content: McpTextContent[] };
  error?: { message: string };
}

type ToolArgs = Record<string, string | number | boolean | Record<string, string | string[]>[]>;

async function callTool(
  token: string,
  toolName: string,
  args: ToolArgs = {},
): Promise<McpToolResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  return res.json() as Promise<McpToolResponse>;
}

function parseToolResponse(body: McpToolResponse): Record<string, string | boolean> {
  const text = body.result?.content[0]?.text ?? "";
  if (text.startsWith("error: ")) return { error: text.slice(7).split("\n")[0] ?? "" };
  if (text === "stopped") return { stopped: true };
  const [url = "", owner = ""] = text.split("\t");
  return { url, devServerId: owner.replace(/^\(dev server |\)$/gu, "") };
}

function createMockWebSocket(): import("ws").WebSocket {
  return {
    close: vi.fn(),
    send: vi.fn(),
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
  } as unknown as import("ws").WebSocket;
}

function isErrorResponse(body: McpToolResponse): boolean {
  return typeof parseToolResponse(body).error === "string";
}
function getErrorText(body: McpToolResponse): string {
  return String(parseToolResponse(body).error ?? "");
}

describe("dev-server MCP tools and signals", () => {
  it.each(["generation", "incarnation", "worktree"] as const)(
    "names the %s guard after runtime I/O without exposing worktree paths",
    async (field) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskNumber: 81, taskSlug: "io-state-copy" });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
        });
        await db
          .update(agents)
          .set({ runtimeId, turnIncarnationId: "incarnation-1", worktreePath: "/private/initial" })
          .where(eq(agents.id, s.coordinator.id));
        const session = buildMcpSession(s, "coordinator", { runtimeId });
        const operation = withRuntimeMcpIoMutationPhases(db, session, "present_file", async () => {
          await db
            .update(agents)
            .set(
              field === "generation"
                ? { executionGeneration: 1 }
                : field === "incarnation"
                  ? { turnIncarnationId: "incarnation-2" }
                  : { worktreePath: "/private/replacement" },
            )
            .where(eq(agents.id, s.coordinator.id));
          return true;
        });
        await expect(operation).rejects.toThrow(
          `Runtime I/O ${field === "worktree" ? "worktree assignment" : field} changed`,
        );
        await expect(operation).rejects.not.toThrow("/private/");
        if (field === "generation")
          await expect(operation).rejects.toThrow("expected: 0, current: 1");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  describe("run_dev_server MCP tool", () => {
    it("returns error when no connected runtime for agent", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Create a task WITHOUT a runtime
        const s = await scaffoldTask(db, {
          taskNumber: 2,
          taskSlug: "dev-server-test-2",
          withRuntime: undefined,
          coordinatorState: "idle",
        });

        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(2),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        const body = await callTool(token, "run_dev_server", {
          command: "npm run dev",
          cwd: "/tmp/project",
        });

        const result = parseToolResponse(body);
        expect(result.error).toMatch(/has no runtime assigned \(runtime: none\)/i);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("is visible to coordinator and worker sessions", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `test-dev-server-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });

        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 3,
          taskSlug: "dev-server-test-3",
          withWorker: true,
          withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
          coordinatorState: "idle",
          workerState: "idle",
        });

        // Test coordinator visibility
        const coordToken = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(3),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        const coordRes = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: `Bearer ${coordToken}`,
              "mcp-protocol-version": "2024-11-05",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
              params: {},
            }),
          }),
        );

        const coordBody = (await coordRes.json()) as { result?: { tools?: { name: string }[] } };
        const coordToolNames = (coordBody.result?.tools ?? []).map((t) => t.name);
        expect(coordToolNames).toContain("run_dev_server");
        expect(coordToolNames).toContain("stop_dev_server");
        expect(coordToolNames).toContain("present_file");

        // Test worker visibility
        const workerToken = await signMcpJwt(
          {
            sub: s.worker?.wireName ?? "worker",
            task: formatTaskSessionClaimForTest(3),
            projectId: s.projectId,
            role: "worker",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        const workerRes = await handleMcpRequest(
          new Request("http://localhost/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json, text/event-stream",
              Authorization: `Bearer ${workerToken}`,
              "mcp-protocol-version": "2024-11-05",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/list",
              params: {},
            }),
          }),
        );

        const workerBody = (await workerRes.json()) as { result?: { tools?: { name: string }[] } };
        const workerToolNames = (workerBody.result?.tools ?? []).map((t) => t.name);
        expect(workerToolNames).toContain("run_dev_server");
        expect(workerToolNames).toContain("stop_dev_server");
        expect(workerToolNames).toContain("present_file");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("stop_dev_server MCP tool", () => {
    it("sends the exact phase-1 dev-server identity", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `stop-dev-server-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 41,
          taskSlug: "stop-dev-server-exact-id",
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "idle",
        });
        const incarnation = crypto.randomUUID();
        await db
          .update(agents)
          .set({
            turnIncarnationId: incarnation,
            devServerId: "dev-server-a",
            devServerUrl: "http://localhost:3000",
          })
          .where(eq(agents.id, s.coordinator.id));

        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(41),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const body = await callTool(token, "stop_dev_server");
        expect(parseToolResponse(body)).toEqual({ stopped: true });

        const { sendRuntimeCommand } = await import("@/server/runtime/commands");
        expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledWith(runtimeId, {
          type: "StopDevServer",
          agentId: String(s.coordinator.id),
          expectedDevServerId: "dev-server-a",
          expectedExecutionGeneration: 0,
          expectedSpawnIncarnationId: incarnation,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("returns error when no connected runtime for agent", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Create a task WITHOUT a runtime
        const s = await scaffoldTask(db, {
          taskNumber: 5,
          taskSlug: "dev-server-test-5",
          withRuntime: undefined,
          coordinatorState: "idle",
        });

        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(5),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        const body = await callTool(token, "stop_dev_server");

        const result = parseToolResponse(body);
        expect(result.error).toMatch(/has no runtime assigned \(runtime: none\)/i);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("present_file MCP tool", () => {
    it("returns error when no connected runtime", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskNumber: 7,
          taskSlug: "dev-server-test-7",
          withRuntime: undefined,
          coordinatorState: "idle",
        });

        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(7),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        const body = await callTool(token, "present_file", {
          path: "/tmp/screenshot.png",
          title: "Screenshot",
        });

        const result = parseToolResponse(body);
        expect(result.error).toMatch(/has no runtime assigned \(runtime: none\)/i);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("DevServerStarted signal handler", () => {
    it("sets devServerUrl on agent row", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `test-dev-server-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });

        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 8,
          taskSlug: "dev-server-test-8",
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "idle",
        });
        await db
          .update(agents)
          .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
          .where(eq(agents.id, s.coordinator.id));

        // Mock WS context
        const mockWs = createMockWebSocket();

        const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs });

        // Handle DevServerStarted signal
        await handleRuntimeSignal(
          {
            type: "DevServerStarted",
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(s.coordinator.id),
            devServerId: "test-dev-id",
            url: "http://localhost:3000",
          },
          ctx,
        );

        // Verify DB state
        const rows = await db
          .select({ devServerId: agents.devServerId, devServerUrl: agents.devServerUrl })
          .from(agents)
          .where(eq(agents.id, s.coordinator.id));
        expect(rows[0]?.devServerId).toBe("test-dev-id");
        expect(rows[0]?.devServerUrl).toBe("http://localhost:3000");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("DevServerStopped signal handler", () => {
    it("clears devServerUrl from agent row", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `test-dev-server-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });

        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 9,
          taskSlug: "dev-server-test-9",
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "idle",
        });
        await db
          .update(agents)
          .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
          .where(eq(agents.id, s.coordinator.id));

        // Set initial devServerUrl
        await db
          .update(agents)
          .set({ devServerId: "test-dev-id", devServerUrl: "http://localhost:3000" })
          .where(eq(agents.id, s.coordinator.id));

        const mockWs = createMockWebSocket();

        const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs });

        // Handle DevServerStopped signal
        await handleRuntimeSignal(
          {
            type: "DevServerStopped",
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(s.coordinator.id),
            devServerId: "test-dev-id",
          },
          ctx,
        );

        // Verify URL was cleared
        const rows = await db
          .select({ devServerId: agents.devServerId, devServerUrl: agents.devServerUrl })
          .from(agents)
          .where(eq(agents.id, s.coordinator.id));
        expect(rows[0]?.devServerId).toBe("test-dev-id");
        expect(rows[0]?.devServerUrl).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("does not let an old stop signal clear a replacement dev server", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `test-dev-server-replacement-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });
        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 901,
          taskSlug: "dev-server-replacement",
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "idle",
        });
        await db
          .update(agents)
          .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
          .where(eq(agents.id, s.coordinator.id));
        await db
          .update(agents)
          .set({
            devServerId: "replacement-dev-id",
            devServerUrl: "http://localhost:4000",
          })
          .where(eq(agents.id, s.coordinator.id));

        await handleRuntimeSignal(
          {
            type: "DevServerStopped",
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(s.coordinator.id),
            devServerId: "old-dev-id",
          },
          testSignalContext({ runtimeId, ws: createMockWebSocket() }),
        );

        const [row] = await db
          .select({
            devServerId: agents.devServerId,
            devServerUrl: agents.devServerUrl,
          })
          .from(agents)
          .where(eq(agents.id, s.coordinator.id));
        expect(row).toEqual({
          devServerId: "replacement-dev-id",
          devServerUrl: "http://localhost:4000",
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("DevServerFailed signal handler", () => {
    it("clears devServerUrl from agent row", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `test-dev-server-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });

        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 10,
          taskSlug: "dev-server-test-10",
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "idle",
        });
        await db
          .update(agents)
          .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
          .where(eq(agents.id, s.coordinator.id));

        // Set initial devServerUrl
        await db
          .update(agents)
          .set({ devServerId: "test-dev-id-fail", devServerUrl: "http://localhost:3000" })
          .where(eq(agents.id, s.coordinator.id));

        const mockWs = createMockWebSocket();

        const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs });

        // Handle DevServerFailed signal
        await handleRuntimeSignal(
          {
            type: "DevServerFailed",
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(s.coordinator.id),
            devServerId: "test-dev-id-fail",
            error: "Port already in use",
          },
          ctx,
        );

        // Verify URL was cleared
        const rows = await db
          .select({ devServerId: agents.devServerId, devServerUrl: agents.devServerUrl })
          .from(agents)
          .where(eq(agents.id, s.coordinator.id));
        expect(rows[0]?.devServerId).toBe("test-dev-id-fail");
        expect(rows[0]?.devServerUrl).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("AgentArtifact signal handler (screenshot)", () => {
    it("decodes base64 PNG, writes to disk, and creates artifact row", async () => {
      const { db, pglite } = await createTestDatabase();
      let uploadsDir: string | undefined;
      try {
        // Set UPLOADS_DIR for this test
        uploadsDir = await fsp.realpath(
          await fsp.mkdtemp(path.join(os.tmpdir(), "unc-dev-server-uploads-")),
        );
        process.env.UPLOADS_DIR = uploadsDir;
        resetServerEnvCache();

        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `test-dev-server-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });

        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 11,
          taskSlug: "dev-server-test-11",
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "idle",
        });
        await db
          .update(agents)
          .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
          .where(eq(agents.id, s.coordinator.id));

        // Create a simple 1x1 PNG in base64
        const pngBuffer = Buffer.from([
          0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
          0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90,
          0x77, 0x53, 0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x08, 0x99, 0x63, 0xf8,
          0x0f, 0x00, 0x00, 0x01, 0x01, 0x00, 0x05, 0xf1, 0x6e, 0x6b, 0x40, 0x00, 0x00, 0x00, 0x00,
          0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
        ]);
        const base64Png = pngBuffer.toString("base64");

        const mockWs = createMockWebSocket();

        const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs });

        // Handle AgentArtifact signal
        await handleRuntimeSignal(
          {
            type: "AgentArtifact",
            presentId: crypto.randomUUID(),
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(s.coordinator.id),
            mimeType: "image/png",
            filename: "screenshot.png",
            title: "Test Screenshot",
            contents: base64Png,
          },
          ctx,
        );

        // Verify artifact was created in DB
        const artifactRows = await db
          .select()
          .from(artifacts)
          .where(eq(artifacts.taskId, s.taskId));

        expect(artifactRows).toHaveLength(1);
        const artifact = artifactRows[0];
        if (!artifact) {
          throw new Error("Expected artifact to be created");
        }
        expect(artifact.type).toBe("screenshot");
        expect(artifact.title).toBe("Test Screenshot");
        expect(artifact.agentId).toBe(s.coordinator.id);

        expect(artifact.blobId).not.toBeNull();
        expect(artifact.refData.storedPath).toBeUndefined();
        const stored = await resolveArtifactBlob(db, artifact);
        if (!stored) throw new Error("Expected stored artifact");
        expect(await buffer(await stored.storage.read(stored.key))).toEqual(pngBuffer);
      } finally {
        if (uploadsDir) await fsp.rm(uploadsDir, { recursive: true, force: true });
        delete process.env.UPLOADS_DIR;
        resetServerEnvCache();
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("AgentArtifact signal handler (non-image / PDF)", () => {
    it("uses type 'pdf' and application/pdf content-type for PDF mimeType", async () => {
      const { db, pglite } = await createTestDatabase();
      let uploadsDir: string | undefined;
      try {
        uploadsDir = await fsp.realpath(
          await fsp.mkdtemp(path.join(os.tmpdir(), "unc-dev-server-pdf-")),
        );
        process.env.UPLOADS_DIR = uploadsDir;
        resetServerEnvCache();

        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `test-dev-server-pdf-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });

        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 12,
          taskSlug: "dev-server-test-12",
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "idle",
        });
        await db
          .update(agents)
          .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
          .where(eq(agents.id, s.coordinator.id));

        // Minimal PDF bytes (not a valid PDF, just enough to test storage)
        const pdfBuffer = Buffer.from("%PDF-1.4 fake pdf content");
        const base64Pdf = pdfBuffer.toString("base64");

        const mockWs = createMockWebSocket();
        const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs });

        await handleRuntimeSignal(
          {
            type: "AgentArtifact",
            presentId: crypto.randomUUID(),
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(s.coordinator.id),
            mimeType: "application/pdf",
            filename: "report.pdf",
            title: "Test PDF",
            contents: base64Pdf,
          },
          ctx,
        );

        const artifactRows = await db
          .select()
          .from(artifacts)
          .where(eq(artifacts.taskId, s.taskId));

        expect(artifactRows).toHaveLength(1);
        const artifact = artifactRows[0];
        if (!artifact) throw new Error("Expected artifact to be created");

        // application/pdf → type "pdf", rendered inline in the dialog
        expect(artifact.type).toBe("pdf");
        expect(artifact.title).toBe("Test PDF");

        // mimeType persisted in refData
        const refData = artifact.refData as {
          storedPath?: string;
          mimeType?: string;
          filename?: string;
        };
        expect(refData.mimeType).toBe("application/pdf");
        expect(refData.filename).toBe("report.pdf");
        expect(artifact.blobId).not.toBeNull();
        expect(refData.storedPath).toBeUndefined();
        const stored = await resolveArtifactBlob(db, artifact);
        if (!stored) throw new Error("Expected stored artifact");
        expect(await buffer(await stored.storage.read(stored.key))).toEqual(pdfBuffer);
      } finally {
        if (uploadsDir) await fsp.rm(uploadsDir, { recursive: true, force: true });
        delete process.env.UPLOADS_DIR;
        resetServerEnvCache();
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("PlaywrightSessionsChanged signal handler", () => {
    it("writes sessions to agents.playwright_sessions", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `test-pw-sessions-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });

        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 13,
          taskSlug: "dev-server-test-13",
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "idle",
        });
        await db
          .update(agents)
          .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
          .where(eq(agents.id, s.coordinator.id));

        const mockWs = createMockWebSocket();
        const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs });

        const sessions = [
          { name: "session-1", browser: "chromium", startedAt: 1700000000000 },
          { name: "session-2", browser: "firefox", startedAt: 1700000001000 },
        ];

        await handleRuntimeSignal(
          {
            type: "PlaywrightSessionsChanged",
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(s.coordinator.id),
            sessions,
          },
          ctx,
        );

        const agentRow = await db
          .select({ playwrightSessions: agents.playwrightSessions })
          .from(agents)
          .where(eq(agents.id, s.coordinator.id))
          .limit(1);

        expect(agentRow[0]?.playwrightSessions).toEqual(sessions);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("clears playwright_sessions when sessions array is empty", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const accountId = ulid();
        await db.insert(accounts).values({
          id: accountId,
          slug: `test-pw-sessions-clear-${accountId.slice(0, 8)}`,
          createdAt: new Date(),
        });

        const { runtimeId } = await createTestRuntime(db, {
          accountId: accountId,
        });
        const s = await scaffoldTask(db, {
          taskNumber: 14,
          taskSlug: "dev-server-test-14",
          withRuntime: { coordinatorRuntimeId: runtimeId },
          coordinatorState: "idle",
        });
        await db
          .update(agents)
          .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
          .where(eq(agents.id, s.coordinator.id));

        // Pre-populate sessions
        await db
          .update(agents)
          .set({
            playwrightSessions: [{ name: "old-session", browser: "webkit", startedAt: 1000 }],
          })
          .where(eq(agents.id, s.coordinator.id));

        const mockWs = createMockWebSocket();
        const ctx: RuntimeSignalContext = testSignalContext({ runtimeId, ws: mockWs });

        // Signal empty sessions (teardown)
        await handleRuntimeSignal(
          {
            type: "PlaywrightSessionsChanged",
            executionGeneration: 0,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            agentId: String(s.coordinator.id),
            sessions: [],
          },
          ctx,
        );

        const agentRow = await db
          .select({ playwrightSessions: agents.playwrightSessions })
          .from(agents)
          .where(eq(agents.id, s.coordinator.id))
          .limit(1);

        expect(agentRow[0]?.playwrightSessions).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });

  describe("run_dev_server waiter cleanup on sendRuntimeCommand failure", () => {
    it.each([
      [new CommandAckRejectedError("test-cmd", "unknown agent"), "Command rejected: unknown agent"],
      [new CommandNotDispatchedError("no connected runtime"), "no connected runtime"],
      [
        new CommandPayloadTooLargeError(200, 100),
        "Runtime command payload is 200 bytes; maximum is 100 bytes",
      ],
      [new SessionSupersededError("old socket"), "Runtime session changed; retry the same call."],
      [
        new CommandAckLostError({
          runtimeId: "rt",
          commandId: "cmd",
          commandType: "RunDevServer",
          dispatchedAt: new Date(),
          message: "lost socket",
        }),
        "Runtime command may have executed; retry the same call before starting another operation.",
      ],
      [
        new CommandAckTimeoutError({
          runtimeId: "rt",
          commandId: "cmd",
          commandType: "RunDevServer",
          dispatchedAt: new Date(),
          timeoutMs: 10,
        }),
        "Runtime command may have executed; retry the same call before starting another operation.",
      ],
    ] as const)("cleans up waiter and exposes typed command failure %s", async (failure, text) => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Create runtime and task with agent
        const s = await scaffoldTask(db, {
          taskNumber: 800,
          taskSlug: "task-800",
          coordinatorState: "idle",
        });
        const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
        await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));

        await db
          .update(agents)
          .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, s.coordinator.id));

        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(800),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        // Make sendRuntimeCommand reject with CommandAckRejectedError
        const { sendRuntimeCommand } = await import("@/server/runtime/commands");
        vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(failure);

        // No waiter before the call
        expect(pendingDevServerWaiterCount()).toBe(0);

        const deadline = captureResultDeadline();
        const request = callTool(token, "run_dev_server", {
          command: "npm run dev",
          cwd: "/workspace",
        });
        try {
          const body = await request;
          expect(deadline.handle()).toBeDefined();
          expect(deadline.cleared).toHaveBeenCalledWith(deadline.handle());

          // Response must be an error
          expect(isErrorResponse(body)).toBe(true);
          expect(getErrorText(body)).toBe(text);

          // No dangling waiter
          expect(pendingDevServerWaiterCount()).toBe(0);
        } finally {
          deadline.fire();
          try {
            await request;
          } finally {
            deadline.restore();
          }
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("cleans up waiter when sendRuntimeCommand times out (generic Error)", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          taskNumber: 801,
          taskSlug: "task-801",
          coordinatorState: "idle",
        });
        const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
        await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));

        await db
          .update(agents)
          .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, s.coordinator.id));

        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(801),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        // Make sendRuntimeCommand reject with a generic Error (timeout scenario)
        const { sendRuntimeCommand } = await import("@/server/runtime/commands");
        vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
          new Error("Command RunDevServer timeout on runtime r1 after 30000ms: cmd-1"),
        );

        expect(pendingDevServerWaiterCount()).toBe(0);

        const deadline = captureResultDeadline();
        const request = callTool(token, "run_dev_server", {
          command: "npm run dev",
          cwd: "/workspace",
        });
        try {
          const body = await request;
          expect(deadline.handle()).toBeDefined();
          expect(deadline.cleared).toHaveBeenCalledWith(deadline.handle());

          expect(isErrorResponse(body)).toBe(true);

          // Waiter must be cleaned up despite the failure
          expect(pendingDevServerWaiterCount()).toBe(0);
          expect(getErrorText(body)).toBe("Internal server error");
        } finally {
          deadline.fire();
          try {
            await request;
          } finally {
            deadline.restore();
          }
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("cleans up waiter when agent has no connected runtime", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        // Scaffold without withRuntime — agent has runtimeId=null
        const s = await scaffoldTask(db, {
          taskNumber: 802,
          taskSlug: "task-802",
          withRuntime: undefined,
          coordinatorState: "idle",
        });

        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(802),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );

        const body = await callTool(token, "run_dev_server", {
          command: "npm run dev",
          cwd: "/workspace",
        });

        expect(isErrorResponse(body)).toBe(true);
        expect(getErrorText(body)).toMatch(/has no runtime assigned \(runtime: none\)/i);
        expect(pendingDevServerWaiterCount()).toBe(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

function captureResultDeadline() {
  const nativeSetTimeout = globalThis.setTimeout;
  const nativeClearTimeout = globalThis.clearTimeout;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fire: (() => void) | undefined;
  let registered!: () => void;
  const registration = new Promise<void>((resolve) => {
    registered = resolve;
  });
  const cleared = vi.spyOn(globalThis, "clearTimeout");
  const scheduled = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback, delay, ...args: TimerArgs) => {
      if (delay !== 120000) return nativeSetTimeout(callback, delay, ...args);
      if (timer) throw new Error("duplicate result deadline");
      fire = () => {
        callback(...args);
      };
      // A native hang guard releases the held waiter even if the request awaits it.
      timer = nativeSetTimeout(() => {
        const release = fire;
        fire = undefined;
        release?.();
      }, 30_000);
      timer.unref();
      registered();
      return timer;
    });
  return {
    registered: registration,
    cleared,
    handle: () => timer,
    fire: () => {
      const callback = fire;
      fire = undefined;
      callback?.();
    },
    restore: () => {
      if (timer) nativeClearTimeout(timer);
      scheduled.mockRestore();
      cleared.mockRestore();
    },
  };
}

describe("transient dev-server startup", () => {
  it.each(["success", "failure"] as const)(
    "observes remote %s after an empty lookup without a local hint",
    async (outcome) => {
      const { db, pglite } = await createTestDatabase();
      const replicas = await completionTestReplicas();
      setCompletionStoreForTests(replicas.a);
      const a = createDevServerWaiter(),
        b = createDevServerWaiter();
      try {
        const task = await scaffoldTask(db, { taskNumber: 999, withWorker: false });
        const runtime = await createTestRuntime(db, {
          accountId: task.accountId,
        });
        const owner = {
          id: crypto.randomUUID(),
          taskId: task.taskId,
          agentId: task.coordinator.id,
          runtimeId: runtime.runtimeId,
          executionGeneration: 0,
          spawnIncarnationId: crypto.randomUUID(),
        };
        await db
          .update(agents)
          .set({
            runtimeId: owner.runtimeId,
            turnIncarnationId: owner.spawnIncarnationId,
            devServerId: null,
            devServerUrl: null,
          })
          .where(eq(agents.id, owner.agentId));
        await reserveDevServerRequest(owner);
        const hint = a.register(owner.id, 5_000);
        const pending = Promise.withResolvers<undefined>();
        const result = waitForDevServer(db, owner, hint.settled, Date.now() + 5_000, () => {
          pending.resolve(undefined);
        }).then(
          (url) => url,
          (error: Error) => {
            expect(error).toBeInstanceOf(DevServerStartFailedError);
            return error.message;
          },
        );
        await pending.promise;
        setCompletionStoreForTests(replicas.b);
        const signal = {
          agentId: String(owner.agentId),
          devServerId: owner.id,
          executionGeneration: 0,
          spawnIncarnationId: owner.spawnIncarnationId,
          ...(outcome === "success"
            ? { type: "DevServerStarted" as const, url: "http://localhost:3000" }
            : { type: "DevServerFailed" as const, error: "startup failed on B" }),
        };
        await completeDevServerRequest(
          db,
          "wrong-runtime",
          signal,
          testCompletionAuthority(owner.runtimeId),
        );
        await completeDevServerRequest(
          db,
          owner.runtimeId,
          { ...signal, executionGeneration: 1 },
          testCompletionAuthority(owner.runtimeId),
        );
        expect((await completionStore().read("dev-server", owner.id))?.outcome.state).toBe(
          "pending",
        );
        await completeDevServerRequest(
          db,
          owner.runtimeId,
          signal,
          testCompletionAuthority(owner.runtimeId),
        );
        b.wake(owner.id);
        expect(a.count()).toBe(1);
        expect(await result).toBe(
          outcome === "success" ? "http://localhost:3000" : "startup failed on B",
        );
        // Duplicate or contradictory terminal signals cannot replace the accepted outcome.
        await completeDevServerRequest(
          db,
          owner.runtimeId,
          {
            ...signal,
            type: "DevServerFailed",
            error: "late failure",
          },
          testCompletionAuthority(owner.runtimeId),
        );
        if (outcome === "success")
          await expect(waitForDevServer(db, owner, hint.settled, Date.now() - 1)).resolves.toBe(
            "http://localhost:3000",
          );
        await expect(
          waitForDevServer(
            db,
            { ...owner, spawnIncarnationId: crypto.randomUUID() },
            hint.settled,
            Date.now() - 1,
          ),
        ).rejects.toBeInstanceOf(DevServerStartTimeoutError);
        hint.release();
        expect(a.count()).toBe(0);
      } finally {
        a.clear();
        b.clear();
        await replicas.close();
        await destroyTestDatabase(pglite);
      }
    },
  );
});
