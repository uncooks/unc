import { readPresentationFields } from "../helpers/runtime-materialization";
import { testCompletionAuthority } from "../helpers/runtime-signal";
import { setCompletionStoreForTests } from "@/server/replica/completions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { count, eq } from "drizzle-orm";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { agents, taskWireframeAttachments, wireframeRevisions } from "@/server/db/schema";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import {
  CommandAckLostError,
  CommandAckTimeoutError,
  CommandNotDispatchedError,
} from "@/server/runtime/command-errors";
import { SessionSupersededError } from "@/server/runtime/session-authority";
import * as completionPolling from "@/server/runtime/completion-hints";
import { completionTestReplicas } from "../helpers/replica";
import { completeWireframePresentation } from "@/server/runtime/wireframe-waiter";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeCommandBody } from "@/server/runtime/protocol";
import { createWireframe, wireframeCopy } from "@/lib/wireframe/model";

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

vi.mock("@/server/runtime/connection", async () => {
  const actual = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => true),
  };
});

interface McpResponse {
  result?: { content?: { text: string }[] };
}

function styledDocument() {
  const document = wireframeCopy(createWireframe());
  document.title = "Account settings";
  const root = document.elements[0];
  if (!root) throw new Error("missing root");
  root.name = document.title;
  document.theme = {
    colors: { surface: "#ffffff" },
    typography: {
      fontFamily: "inter",
      fontSize: 14,
      fontWeight: 400,
      lineHeight: 1.5,
      letterSpacing: 0,
    },
    components: {
      root: { backgroundColor: "$surface" },
      container: { backgroundColor: "$surface" },
    },
  };
  return document;
}

async function callPresent(
  token: string,
  id: number,
  input: { path: string; rationale: string; base_ref?: string },
): Promise<McpResponse> {
  const response = await handleMcpRequest(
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
        id,
        method: "tools/call",
        params: { name: "present_wireframe", arguments: input },
      }),
    }),
  );
  return response.json() as Promise<McpResponse>;
}

function result(response: McpResponse): Record<string, string> {
  const text = response.result?.content?.[0]?.text ?? "";
  return text.startsWith("error: ")
    ? { error: text.slice(7) }
    : (readPresentationFields(text) as Record<string, string>);
}

beforeEach(() => {
  setCompletionStoreForTests(undefined);
  process.env.VITEST = "true";
  vi.mocked(sendRuntimeCommand).mockReset();
});

describe("present_wireframe MCP tool", () => {
  it("returns the runtime ENOENT rejection and records one ERROR", async () => {
    const { db, pglite } = await createTestDatabase();
    const tracing = await import("@/server/tracing");
    const record = vi.spyOn(tracing, "recordError");
    try {
      const scaffold = await scaffoldTask(db, { taskNumber: 924, withWorker: false });
      const runtime = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, scaffold.coordinator.id));
      const token = await signMcpJwt(
        {
          sub: scaffold.coordinator.wireName,
          task: formatTaskSessionClaimForTest(scaffold.taskNumber),
          projectId: scaffold.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
        new CommandAckRejectedError("command", "ENOENT: /w1/missing.wireframe.json"),
      );
      const response = await callPresent(token, 72, {
        path: "/w1/missing.wireframe.json",
        rationale: "Draft",
      });
      expect(response.result).toMatchObject({ isError: true });
      expect(result(response).error).toContain("ENOENT: /w1/missing.wireframe.json");
      expect(record).toHaveBeenCalledTimes(1);
    } finally {
      record.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["not-dispatched", "session-superseded", "ack-lost", "ack-timeout"] as const)(
    "retries an invocation across replicas after %s with the correct dispatch count",
    async (failure) => {
      const ambiguous = failure === "ack-lost" || failure === "ack-timeout";
      const { db, pglite } = await createTestDatabase();
      const replicas = await completionTestReplicas();
      setCompletionStoreForTests(replicas.a);
      try {
        const scaffold = await scaffoldTask(db, { taskNumber: 923, withWorker: false });
        const runtime = await createTestRuntime(db, {
          accountId: scaffold.accountId,
        });
        await db
          .update(agents)
          .set({ runtimeId: runtime.runtimeId, turnIncarnationId: crypto.randomUUID() })
          .where(eq(agents.id, scaffold.coordinator.id));
        const token = await signMcpJwt(
          {
            sub: scaffold.coordinator.wireName,
            task: formatTaskSessionClaimForTest(scaffold.taskNumber),
            projectId: scaffold.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const dispatched = {
          runtimeId: runtime.runtimeId,
          commandId: "present-command",
          commandType: "PresentWireframe",
          dispatchedAt: new Date(),
        };
        const errors = {
          "not-dispatched": new CommandNotDispatchedError("runtime disconnected before send"),
          "session-superseded": new SessionSupersededError("Runtime relay session changed"),
          "ack-lost": new CommandAckLostError({
            ...dispatched,
            message: "runtime disconnected after send",
          }),
          "ack-timeout": new CommandAckTimeoutError({ ...dispatched, timeoutMs: 120_000 }),
        };
        vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(errors[failure]);
        const input = { path: "/w1/settings.wireframe.json", rationale: "Draft" };
        expect(result(await callPresent(token, 71, input)).error).toContain(
          ambiguous
            ? "may have executed; retry the same call"
            : failure === "not-dispatched"
              ? "runtime disconnected before send"
              : "Runtime session changed",
        );
        const firstCommand = vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1];
        if (firstCommand?.type !== "PresentWireframe") throw new Error("missing presentation");
        const pending = await replicas.b.read("wireframe", firstCommand.presentId);
        expect(pending?.outcome.state ?? null).toBe(ambiguous ? "pending" : null);

        setCompletionStoreForTests(replicas.b);
        vi.mocked(sendRuntimeCommand).mockImplementation(async (runtimeId, command) => {
          if (command.type === "PresentWireframe") {
            expect(command.presentId).not.toBe(firstCommand.presentId);
            await completeWireframePresentation(
              db,
              runtimeId,
              {
                type: "WireframePresented",
                agentId: command.agentId,
                executionGeneration: command.expectedExecutionGeneration,
                spawnIncarnationId: command.expectedSpawnIncarnationId,
                presentId: command.presentId,
                contents: JSON.stringify(styledDocument()),
              },
              testCompletionAuthority(runtimeId),
            );
          } else if (command.type === "AttachWireframeBundle") {
            const suffix = command.ref.split("/").at(-1);
            return {
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
              accepted: true,
              result: {
                ref: command.ref,
                path: `/tmp/${suffix}.wireframe.json`,
                preview_path: `/tmp/${suffix}.png`,
              },
            };
          } else throw new Error("unexpected command");
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            accepted: true,
          };
        });
        if (ambiguous)
          vi.spyOn(completionPolling, "pollRuntimeCompletion").mockResolvedValueOnce(null);
        const retry = result(await callPresent(token, 71, input));
        const presentations = vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "PresentWireframe");
        expect(presentations).toHaveLength(ambiguous ? 1 : 2);
        if (!ambiguous) {
          expect(retry.ref).toMatch(/\/wireframe\/\d+-1$/);
          expect(await db.select().from(wireframeRevisions)).toHaveLength(1);
        } else {
          expect(retry.error).toContain("it may still commit");
          expect((await replicas.a.read("wireframe", firstCommand.presentId))?.outcome.state).toBe(
            "pending",
          );
          expect(await db.select().from(wireframeRevisions)).toHaveLength(0);
        }
      } finally {
        vi.restoreAllMocks();
        setCompletionStoreForTests(undefined);
        await replicas.close();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("commits, associates, materializes, and replays one completed invocation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, {
        taskNumber: 921,
        withWorker: false,
      });
      const runtime = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      const incarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
        .where(eq(agents.id, scaffold.coordinator.id));
      const contents = JSON.stringify(styledDocument());
      let attachAttempts = 0;
      vi.mocked(sendRuntimeCommand).mockImplementation(
        async (_runtimeId: string, command: RuntimeCommandBody) => {
          if (command.type === "PresentWireframe") {
            await completeWireframePresentation(
              db,
              _runtimeId,
              {
                type: "WireframePresented",
                agentId: command.agentId,
                executionGeneration: command.expectedExecutionGeneration,
                spawnIncarnationId: command.expectedSpawnIncarnationId,
                presentId: command.presentId,
                contents,
              },
              testCompletionAuthority(_runtimeId),
            );
            return Promise.resolve({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
              accepted: true,
            });
          }
          if (command.type !== "AttachWireframeBundle") throw new Error("unexpected command");
          attachAttempts += 1;
          if (attachAttempts === 1) throw new Error("capture failed after revision commit");
          const parsed = /wireframe\/(\d+)-(\d+)$/.exec(command.ref);
          if (!parsed) throw new Error("unexpected ref");
          const suffix = `${parsed[1]}-${parsed[2]}`;
          return Promise.resolve({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            accepted: true,
            result: {
              ref: command.ref,
              path: `/tmp/${suffix}.wireframe.json`,
              preview_path: `/tmp/${suffix}.png`,
            },
          });
        },
      );
      const token = await signMcpJwt(
        {
          sub: scaffold.coordinator.wireName,
          task: formatTaskSessionClaimForTest(scaffold.taskNumber),
          projectId: scaffold.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const first = result(
        await callPresent(token, 17, { path: "/w1/settings.wireframe.json", rationale: "Draft" }),
      );
      expect(first.error).toBe("Internal server error");

      const replay = result(
        await callPresent(token, 17, { path: "/w1/settings.wireframe.json", rationale: "Draft" }),
      );
      expect(replay).toMatchObject({ title: "Account settings" });
      expect(replay.ref).toMatch(/^unc:\/\/.+\/wireframe\/\d+-1$/);
      expect(replay.path).toMatch(/\.wireframe\.json$/);
      expect(replay.preview_path).toMatch(/\.png$/);
      const commands = vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[1].type);
      expect(commands.filter((type) => type === "PresentWireframe")).toHaveLength(1);
      expect(commands.filter((type) => type === "AttachWireframeBundle")).toHaveLength(2);

      const [revisionCount] = await db.select({ value: count() }).from(wireframeRevisions);
      const [attachmentCount] = await db.select({ value: count() }).from(taskWireframeAttachments);
      expect(revisionCount?.value).toBe(1);
      expect(attachmentCount?.value).toBe(1);
      const next = result(
        await callPresent(token, 18, {
          path: "/w1/settings.wireframe.json",
          rationale: "Revise",
          base_ref: replay.ref,
        }),
      );
      expect(next.ref).toMatch(/-2$/);
      const stale = result(
        await callPresent(token, 19, {
          path: "/w1/settings.wireframe.json",
          rationale: "Stale edit",
          base_ref: replay.ref,
        }),
      );
      expect(stale.error).toBe("Wireframe base revision is no longer current");
      const [afterConflict] = await db.select({ value: count() }).from(wireframeRevisions);
      expect(afterConflict?.value).toBe(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { contents: "{", expected: "Wireframe file is not valid JSON" },
    { contents: "{}", expected: "invalid wireframe" },
    {
      contents: JSON.stringify(wireframeCopy(createWireframe())),
      expected: "non-empty color palette",
    },
  ])(
    "refuses invalid presented JSON with actionable copy: $expected",
    async ({ contents, expected }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db, {
          taskNumber: 922,
          withWorker: false,
        });
        const runtime = await createTestRuntime(db, {
          accountId: scaffold.accountId,
        });
        const incarnation = crypto.randomUUID();
        await db
          .update(agents)
          .set({ runtimeId: runtime.runtimeId, turnIncarnationId: incarnation })
          .where(eq(agents.id, scaffold.coordinator.id));
        vi.mocked(sendRuntimeCommand).mockImplementation(
          async (_runtimeId: string, command: RuntimeCommandBody) => {
            if (command.type !== "PresentWireframe") throw new Error("unexpected command");
            await completeWireframePresentation(
              db,
              _runtimeId,
              {
                type: "WireframePresented",
                agentId: command.agentId,
                executionGeneration: command.expectedExecutionGeneration,
                spawnIncarnationId: command.expectedSpawnIncarnationId,
                presentId: command.presentId,
                contents,
              },
              testCompletionAuthority(_runtimeId),
            );
            return Promise.resolve({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "commandAck",
              commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
              accepted: true,
            });
          },
        );
        const token = await signMcpJwt(
          {
            sub: scaffold.coordinator.wireName,
            task: formatTaskSessionClaimForTest(scaffold.taskNumber),
            projectId: scaffold.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const response = result(
          await callPresent(token, 18, { path: "/w1/bad.wireframe.json", rationale: "Bad" }),
        );
        expect(response.error).toContain(expected);
        expect(response.error).not.toContain("Internal server error");
        expect(response.error).not.toContain('"path":');
        const [revisionCount] = await db.select({ value: count() }).from(wireframeRevisions);
        expect(revisionCount?.value).toBe(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
