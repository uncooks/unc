import { readCoordinationText } from "../helpers/mcp-text";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { formatTaskRef } from "@/lib/unc-ref";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse loose JSON-RPC shapes */
import { describe, expect, it, beforeEach } from "vitest";
import { ulid } from "ulid";
import { and, desc, eq } from "drizzle-orm";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { events, tasks } from "@/server/db/schema";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { readTaskStatus, readTaskFinishedAt } from "../helpers/task-lifecycle";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface McpTextContent {
  type: string;
  text: string;
}

interface McpToolResponse {
  result?: { content: McpTextContent[]; isError?: boolean };
  error?: { message: string };
}

type ToolArgs = Record<string, string | number | boolean | null | undefined>;

async function callTool(
  rawToken: string,
  toolName: string,
  args: ToolArgs = {},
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

function isErrorResponse(body: McpToolResponse): boolean {
  return body.result?.isError === true;
}

interface TaskRefPayload {
  type: "McpToolCall";
  tool: string;
  args: string;
  entityRef?: { kind: string; taskDbId?: string };
}

async function latestToolCallEntityRef(
  db: TestDb,
  taskId: string,
  toolName: string,
): Promise<TaskRefPayload["entityRef"] | undefined> {
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, taskId), eq(events.eventType, "McpToolCall")))
    .orderBy(desc(events.id));
  for (const r of rows) {
    const p = r.payload as TaskRefPayload;
    if (p.tool === toolName) return p.entityRef;
  }
  return undefined;
}

async function insertChildTask(
  db: TestDb,
  opts: {
    projectId: string;
    userId: string;
    relatedTaskId: string | null;
    number: number;
    status?: "created" | "planning" | "running" | "review" | "completed" | "failed" | "cancelled";
  },
): Promise<string> {
  const id = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: opts.projectId,
      number: opts.number,
      relatedTaskId: opts.relatedTaskId,
      slug: `t-${String(opts.number)}`,
      title: "Child",
      content: "Child content",
      brief: "",
      requirePlanApproval: false,
      createdBy: opts.userId,
      kind: "regular",

      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:coordinator-child:${id}`,
    ingress: "mcp_agent",

    receipt: { scope: "project", scopeId: opts.projectId },
  });
  if (opts.status !== undefined && opts.status !== "created") {
    await installLegacyTaskStatusPreset(db, id, opts.status);
  }
  return id;
}

async function mintCoordinatorToken(s: {
  projectId: string;
  taskNumber: number;
  coordinatorWire: string;
}): Promise<string> {
  return signMcpJwt(
    {
      sub: s.coordinatorWire,
      task: formatTaskSessionClaimForTest(s.taskNumber),
      projectId: s.projectId,
      role: "coordinator",
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
}

describe("coordinator cancel_task", () => {
  it("cancels a child task, logs the status event and emits entityRef.taskDbId", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 700,
        taskSlug: "task-700",
        coordinatorState: "working",
      });
      const childId = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: s.taskId,
        number: 701,
      });

      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 700,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "cancel_task", {
        task_id: formatTaskRef(s.projectSlug, 701),
      });
      expect(isErrorResponse(body)).toBe(false);
      const parsed = readCoordinationText(getText(body)) as Record<string, unknown>;
      expect(parsed).toEqual({ ok: true });

      const after = (await db.select().from(tasks).where(eq(tasks.id, childId)).limit(1))[0];
      expect(await readTaskStatus(db, after?.id)).toBe("cancelled");
      expect(await readTaskFinishedAt(db, after?.id)).not.toBeNull();

      const statusEvents = (
        await db.select().from(events).where(eq(events.taskId, childId))
      ).filter((e) => e.eventType === "TaskCancelled");
      expect(statusEvents).toHaveLength(1);

      const replay = await callTool(token, "cancel_task", {
        task_id: formatTaskRef(s.projectSlug, 701),
      });
      expect(isErrorResponse(replay)).toBe(false);
      expect(
        (await db.select().from(events).where(eq(events.taskId, childId))).filter(
          (event) => event.eventType === "TaskCancelled",
        ),
      ).toHaveLength(1);

      const ref = await latestToolCallEntityRef(db, s.taskId, "cancel_task");
      expect(ref?.kind).toBe("task");
      expect(ref?.taskDbId).toBe(childId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("cancels a transitive descendant (grandchild) task — related-of-related is related", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 710,
        taskSlug: "task-710",
        coordinatorState: "working",
      });
      const childId = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: s.taskId,
        number: 711,
      });
      const grandchildId = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: childId,
        number: 712,
      });

      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 710,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "cancel_task", {
        task_id: formatTaskRef(s.projectSlug, 712),
      });
      expect(isErrorResponse(body)).toBe(false);

      const after = (await db.select().from(tasks).where(eq(tasks.id, grandchildId)).limit(1))[0];
      expect(await readTaskStatus(db, after?.id)).toBe("cancelled");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects cancelling the coordinator's own task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 710,
        taskSlug: "task-710",
        taskStatus: "created",
        coordinatorState: "working",
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 710,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "cancel_task", {
        task_id: formatTaskRef(s.projectSlug, 710),
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toMatch(/task not found/i);

      const self = (await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1))[0];
      expect(await readTaskStatus(db, self?.id)).toBe("created");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an unrelated same-project task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 720,
        taskSlug: "task-720",
        coordinatorState: "working",
      });
      const otherId = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: null,
        number: 721,
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 720,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "cancel_task", {
        task_id: formatTaskRef(s.projectSlug, 721),
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toMatch(/task not found/i);

      const after = (await db.select().from(tasks).where(eq(tasks.id, otherId)).limit(1))[0];
      expect(await readTaskStatus(db, after?.id)).toBe("created");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects when the child task is not in `created` status", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 730,
        taskSlug: "task-730",
        coordinatorState: "working",
      });
      const childId = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: s.taskId,
        number: 731,
        status: "running",
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 730,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "cancel_task", {
        task_id: formatTaskRef(s.projectSlug, 731),
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toContain(
        `Task ${formatTaskRef(s.projectSlug, 731)} cannot be cancelled`,
      );
      expect(getText(body)).toContain("required: setup");
      expect(getText(body)).not.toContain(childId);

      const after = (await db.select().from(tasks).where(eq(tasks.id, childId)).limit(1))[0];
      expect(await readTaskStatus(db, after?.id)).toBe("running");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
