import { readCoordinationText } from "../helpers/mcp-text";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse loose JSON-RPC shapes */
import { describe, expect, it, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { tasks } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface McpToolResponse {
  result?: { content: { type: string; text: string }[] };
  error?: { message: string };
}

async function callTool(
  rawToken: string,
  toolName: string,
  args: Record<string, string> = {},
): Promise<McpToolResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${rawToken}`,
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

function getText(body: McpToolResponse): string {
  return body.result?.content[0]?.text ?? "";
}

describe("coordinator fill_task_details", () => {
  // The regression this covers: a coordinator only exists after first start
  // committed `begin_plan_authoring`, so its own task is in the `plan` phase by
  // the time it runs the fill its assignment told it to run. A setup-phase gate
  // here rejected every brief-created task with "Task setup has already
  // finished", leaving title/content blank forever.
  it("fills its own brief-created task while the task is in the plan phase", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 700,
        taskSlug: "task-700",
        taskStatus: "planning",
      });
      await db
        .update(tasks)
        .set({ title: "", content: "", brief: "make the thing work" })
        .where(eq(tasks.id, s.taskId));

      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(700),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      // Parses as typed; the fill stores normalizeMarkdown(content), which does not.
      const refused = await callTool(token, "fill_task_details", {
        title: "Broken diagram",
        content: '```mermaid\nflowchart TD\n  A["a&#34;b"] --> B\n```',
      });
      expect(getText(refused)).toContain("`content` has mermaid diagrams that do not parse");
      const [untouched] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(untouched?.title).toBe("");
      expect(untouched?.content).toBe("");

      const body = await callTool(token, "fill_task_details", {
        title: "Make the thing work",
        content: "Detailed content derived from the brief.",
      });
      expect(readCoordinationText(getText(body))).toEqual({
        ok: true,
        title: "Make the thing work",
      });

      const row = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(row?.title).toBe("Make the thing work");
      expect(row?.content).toBe("Detailed content derived from the brief.");
      // The slug set at creation is not part of the fill.
      expect(row?.slug).toBe("task-700");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("hides database failures during a setup edit and preserves the task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 702,
        taskStatus: "planning",
      });
      await db.update(tasks).set({ brief: "fill this brief" }).where(eq(tasks.id, s.taskId));
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(702),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      await pglite.exec(`
        CREATE FUNCTION reject_setup_edit() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'private-setup-diagnostic'; END; $$;
        CREATE TRIGGER reject_setup_edit BEFORE UPDATE OF title ON tasks
        FOR EACH ROW EXECUTE FUNCTION reject_setup_edit();
      `);
      const body = await callTool(token, "fill_task_details", {
        title: "New title",
        content: "New content",
      });
      expect(readCoordinationText(getText(body))).toEqual({ error: "Internal server error" });
      const [row] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(row?.title).toBe("d");
    } finally {
      await pglite.exec(`
        DROP TRIGGER IF EXISTS reject_setup_edit ON tasks;
        DROP FUNCTION IF EXISTS reject_setup_edit();
      `);
      await destroyTestDatabase(pglite);
    }
  });

  it("still refuses a task that was not created from a brief", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 701,
        taskSlug: "task-701",
        taskStatus: "planning",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(701),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const body = await callTool(token, "fill_task_details", {
        title: "New title",
        content: "New content",
      });
      expect(getText(body)).toMatch(/no brief/i);

      const row = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(row?.title).toBe("d");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
