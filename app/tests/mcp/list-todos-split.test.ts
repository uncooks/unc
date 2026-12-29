import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse loose JSON-RPC shapes */
import { describe, expect, it, beforeEach } from "vitest";
import { ulid } from "ulid";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { todos } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface McpTextContent {
  type: string;
  text: string;
}
interface McpToolResponse {
  result?: { content: McpTextContent[] };
  error?: { message: string };
}

async function callTool(
  token: string,
  toolName: string,
  args: Record<string, unknown> = {},
): Promise<McpToolResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        "x-unc-client": "todos",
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

describe("worker list_todos split (yours vs others)", () => {
  it("separates the caller's todos from other agents', labelling others by owner", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        workerState: "idle",
        taskNumber: 100,
      });
      const worker = must(s.worker, "worker");
      const coordinator = s.coordinator;

      // One todo on the worker (yours), one on the coordinator (an "other" agent).
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        content: "Worker's own assignment",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
      });
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 2,
        content: "Coordinator self-todo (a sibling agent's)",
        kind: "todo",
        targetType: "agent",
        targetAgentId: coordinator.id,
      });

      const token = await signMcpJwt(
        {
          sub: worker.wireName,
          task: formatTaskSessionClaimForTest(100),
          projectId: s.projectId,
          role: "worker",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      // No agent_id → split shape.
      const body = await callTool(token, "list_todos", {});
      expect(body.result?.content[0]?.text).toBe(
        `yours:\n#1\tassignment\topen\nothers:\n#2\ttodo\topen\t@${coordinator.wireName}`,
      );
      const filtered = await callTool(token, "list_todos", { agent_id: worker.wireName });
      expect(filtered.result?.content[0]?.text).toBe("#1\tassignment\topen");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("list_todos status and paging", () => {
  it.each(["coordinator", "worker", "filtered"] as const)(
    "filters before paging the %s view and retains parent refs",
    async (view) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          withWorker: true,
          workerState: "idle",
          taskNumber: 110,
        });
        const worker = must(s.worker, "worker");
        const ids = Array.from({ length: 5 }, () => ulid());
        for (let i = 0; i < 5; i++)
          await db.insert(todos).values({
            id: ids[i] ?? ulid(),
            taskId: s.taskId,
            seq: i + 1,
            content: "body",
            kind: i === 2 ? "question" : "assignment",
            targetType: "agent",
            targetAgentId: i === 3 ? s.coordinator.id : worker.id,
            completed: i === 0,
            parentTodoId: i === 1 ? ids[0] : i === 4 ? ids[1] : null,
          });
        const caller = view === "coordinator" ? s.coordinator : worker;
        const token = await signMcpJwt(
          {
            sub: caller.wireName,
            task: formatTaskSessionClaimForTest(110),
            projectId: s.projectId,
            role: view === "coordinator" ? "coordinator" : "worker",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const filter = view === "filtered" ? { agent_id: worker.wireName } : {};
        const read = async (args: Record<string, unknown> = {}) =>
          (await callTool(token, "list_todos", { ...filter, ...args })).result?.content[0]?.text ??
          "";
        const first = await read({ limit: 2 });
        expect(first).not.toMatch(/^#1\t/mu);
        expect(first).toContain("#2\tassignment\topen");
        expect(first).toContain("parent #1");
        expect(first).toContain("#3\tquestion\topen");
        expect(first).toContain("more: next offset 2");
        const second = await read({ limit: 2, offset: 2 });
        expect(second).toContain("#5\tassignment\topen");
        expect(second).toContain("parent #2");
        expect(second).not.toContain("more:");
        if (view === "worker")
          expect(second).toContain(`others:\n#4\tassignment\topen\t@${s.coordinator.wireName}`);
        const done = await read({ status: "done" });
        expect(done).toContain("#1\tassignment\tdone");
        expect(done).not.toContain("#2\t");
        const all = await read({ status: "all", limit: 1 });
        expect(all).toContain("#1\tassignment\tdone");
        expect(all).toContain("more: next offset 1");
        expect(await read({ offset: 100 })).toBe("none");
        const defaults = await read();
        expect(defaults).not.toContain("#1\t");
        expect(defaults).not.toContain("more:");
        if (view === "coordinator") {
          await db.insert(todos).values(
            Array.from({ length: 48 }, (_, i) => ({
              id: ulid(),
              taskId: s.taskId,
              seq: i + 6,
              content: "body",
              kind: "todo" as const,
              targetType: "agent" as const,
              targetAgentId: worker.id,
            })),
          );
          const defaultPage = await read();
          expect(defaultPage.split("\n").filter((line) => line.startsWith("#"))).toHaveLength(50);
          expect(defaultPage).toContain("more: next offset 50");
          expect(await read({ limit: 200 })).not.toContain("more:");
          expect(await read({ limit: 0 })).toContain("error:");
          expect(await read({ limit: 201 })).toContain("error:");
          expect(await read({ offset: -1 })).toContain("error:");
        }
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
