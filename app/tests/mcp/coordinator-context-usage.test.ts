import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse loose JSON-RPC shapes */
import { describe, expect, it, beforeEach } from "vitest";
import { ulid } from "ulid";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { eq } from "drizzle-orm";
import { agents, events } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { must } from "../helpers/assert";
import { resolveAgents } from "@/server/engine/task-views";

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
        "x-unc-client": "workers",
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

function parsePayload(resp: McpToolResponse): { text: string } {
  const text = must(resp.result?.content[0]?.text, "tool text payload");
  return { text };
}

async function seedContextLength(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
  agentId: number,
  tokensUsed: number,
  tokensMax: number,
  compactions: number,
  createdAt: Date,
): Promise<void> {
  await db.insert(events).values({
    id: ulid(),
    taskId,
    agentId,
    eventType: "ContextLength",
    source: "system",
    payload: {
      type: "ContextLength",
      agentId: String(agentId),
      tokensUsed,
      tokensMax,
      compactions,
    },
    createdAt,
  });
}

describe("coordinator agent-listing tools surface context usage", () => {
  it("list_agents reports context_pct for workers with ContextLength, omits it otherwise", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, workerState: "idle", taskNumber: 100 });
      const worker = must(s.worker, "worker");

      // Two events — the latest (higher createdAt) must win.
      await seedContextLength(
        db,
        s.taskId,
        worker.id,
        10_000,
        200_000,
        1,
        new Date("2026-06-27T10:00:00Z"),
      );
      await seedContextLength(
        db,
        s.taskId,
        worker.id,
        150_000,
        200_000,
        2,
        new Date("2026-06-27T11:00:00Z"),
      );

      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(100),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const resp = await callTool(token, "list_agents", {});
      const text = parsePayload(resp).text;
      expect(text).toContain(`${worker.wireName}\tidle\tcontext 75%\t2 compactions\tDeveloper`);
      expect(text).toContain(`${s.coordinator.wireName}\tworking`);
      expect(text).not.toMatch(/context_used|context_max|context_pct/u);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("get_agent reports context usage for the requested worker", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true, workerState: "idle", taskNumber: 101 });
      const worker = must(s.worker, "worker");

      await seedContextLength(
        db,
        s.taskId,
        worker.id,
        50_000,
        200_000,
        3,
        new Date("2026-06-27T12:00:00Z"),
      );

      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(101),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const resp = await callTool(token, "get_agent", { agent_id: worker.wireName });
      const text = parsePayload(resp).text;
      expect(text).toContain("context: 25%");
      expect(text).toContain("compactions: 3");
      expect(text).not.toMatch(/context_used|context_max|context_pct/u);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("coordinator tools report logical idle for TTL rest", () => {
  it.each(["idle_ttl", "user_stop", null])(
    "maps only idle_ttl for both listing tools, reason=%s",
    async (stopReason) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskNumber: 104 });
        const worker = must(s.worker, "worker");
        await db
          .update(agents)
          .set({
            state: "unknown",
            pid: null,
            stopReason,
            intentionalStopAt: stopReason === null ? null : new Date(),
          })
          .where(eq(agents.id, worker.id));
        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(104),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const state = stopReason === "idle_ttl" ? "idle" : "stopped";
        const list = parsePayload(await callTool(token, "list_agents")).text;
        expect(list).toContain(`${worker.wireName}\t${state}`);
        const detail = parsePayload(
          await callTool(token, "get_agent", { agent_id: worker.wireName }),
        ).text;
        expect(detail).toContain(`state: ${state}`);
        const sidebarAgents = await resolveAgents(db, s.taskId);
        expect(sidebarAgents.find((a) => a.id === worker.id)).toMatchObject({
          state: "unknown",
          pid: null,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
