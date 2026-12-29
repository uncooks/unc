/* eslint-disable @typescript-eslint/no-restricted-types -- MCP capture server callback erasure */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { tasks } from "@/server/db/schema";
import { registerTodoTools } from "@/server/mcp/tools/todos";
import { registerCoordinatorTools } from "@/server/mcp/tools/coordinator";
import { okJson, type RunTool } from "@/server/mcp/register-tools";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, createValidatorTopology, scaffoldTask } from "../helpers/fixtures";

describe("coordinator delegation registration", () => {
  it.each([true, false])("registers delegation tools with solo=%s", async (solo) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      const names: string[] = [];
      const server = {
        registerTool(name: string) {
          names.push(name);
        },
      } as unknown as McpServer;
      const session = buildMcpSession(scaffold, "coordinator", { solo });
      const runTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as never);
      registerCoordinatorTools(server, db, session, runTool, undefined, undefined, undefined, true);
      registerTodoTools(server, db, session, runTool, undefined, undefined, true);
      for (const name of [
        "assign",
        "fork_agent",
        "add_worker",
        "stop_agent",
        "ask_agent",
        "get_agent",
        "list_agents",
      ]) {
        expect(names.filter((entry) => entry === name)).toHaveLength(1);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("coordinator validation requests", () => {
  it("does not register request_validation even with an eligible validator and effort on", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const scaffold = await scaffoldTask(db, { taskStatus: "running" });
      await db
        .update(tasks)
        .set({ validationEffort: "light" })
        .where(eq(tasks.id, scaffold.taskId));
      await createValidatorTopology(db, scaffold, { count: 1, defaultIndex: 0 });
      const names: string[] = [];
      const server = {
        registerTool(name: string) {
          names.push(name);
        },
      } as unknown as McpServer;
      const runTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as never);
      registerCoordinatorTools(
        server,
        db,
        buildMcpSession(scaffold, "coordinator", { validationEffort: "light" }),
        runTool,
      );
      expect(names).toContain("submit_result");
      expect(names).not.toContain("request_validation");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
