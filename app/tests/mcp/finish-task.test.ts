import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { describe, expect, it } from "vitest";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

async function request(token: string, method: "tools/list" | "tools/call", params: object) {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  return response.json() as Promise<{
    result?: { tools?: { name: string }[]; content?: { type: string; text: string }[] };
  }>;
}

describe("completion tool registration", () => {
  it("exposes submit_result and rejects every removed completion alias", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(s.taskNumber),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const listed = await request(token, "tools/list", {});
      const names = (listed.result?.tools ?? []).map((tool) => tool.name);
      expect(names).toContain("submit_result");
      expect(names).not.toContain("finish_task");
      expect(names).not.toContain("complete_goal_child");
      expect(names).not.toContain("return_goal_child_to_work");

      for (const name of ["finish_task", "complete_goal_child", "return_goal_child_to_work"]) {
        const body = await request(token, "tools/call", { name, arguments: {} });
        expect(body.result?.content?.[0]?.text).toMatch(/not found/i);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
