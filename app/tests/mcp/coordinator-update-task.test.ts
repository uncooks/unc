import { attachFixtureRepository } from "../helpers/fixtures";
import { seedTaskOwners } from "../helpers/fixtures";
import { readCoordinationText, readTaskText } from "../helpers/mcp-text";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { seedProjectGitToken } from "../helpers/secrets";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { formatTaskRef } from "@/lib/unc-ref";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse loose JSON-RPC shapes */
import { describe, expect, it, beforeEach } from "vitest";
import { ulid } from "ulid";
import { and, desc, eq } from "drizzle-orm";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { events, members, plans, projects, tasks, todos } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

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

type ToolArgs = Record<
  string,
  string | number | boolean | null | undefined | Record<string, unknown> | Record<string, unknown>[]
>;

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
        ...(toolName === "create_todo" ? { "x-unc-client": "todos" } : {}),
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
  const content = body.result?.content[0];
  if (content?.type !== "text") return false;
  const parsed = readCoordinationText(content.text) as { error?: string };
  return typeof parsed.error === "string";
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
    if (p.tool === toolName) {
      return p.entityRef;
    }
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
    title?: string;
    content?: string;
    brief?: string;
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
      title: opts.title ?? "Original",
      content: opts.content ?? "Original content",
      brief: opts.brief ?? "",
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

describe("coordinator update_task", () => {
  it("hides both Alice-owned and other-user managers and PAT hosts from Alice ordinary coordinator", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, coordinatorState: "working" });
      const other = await scaffoldTask(db, { withWorker: false });
      await db.insert(members).values({
        id: ulid(),
        organizationId: s.accountId,
        userId: other.userId,
        role: "admin",
        createdAt: new Date(),
      });
      const ids: string[] = [];
      for (const [index, kind] of ["foreign", "owned", "pat"].entries()) {
        const id = await insertChildTask(db, {
          projectId: s.projectId,
          userId: kind === "owned" ? s.userId : other.userId,
          relatedTaskId: null,
          number: s.taskNumber + index + 1,
          title: kind,
        });
        await updateTaskPolicy(db, id, {
          kind: "manager",
          workflowId: kind === "pat" ? null : s.workflowId,
        });
        ids.push(id);
      }
      const [foreign, owned, pat] = ids;
      if (!foreign || !owned || !pat) throw new Error("private fixture missing");
      // A legacy related pointer must not expose a private ancestor in the output.
      const visible = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: foreign,
        number: s.taskNumber + 4,
        title: "visible",
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: s.taskNumber,
        coordinatorWire: s.coordinator.wireName,
      });
      const rows: { id: string; title: string; expected_goal_task_id?: string }[] = [];
      for (let offset = 0; offset < 8; offset++) {
        const response = await callTool(token, "list_tasks", { limit: 1, offset });
        const page = readTaskText(getText(response));
        rows.push(...page.tasks);
        if (!page.has_more) break;
      }
      expect(rows.map((row) => row.title).sort()).toEqual(
        [
          (await db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, s.taskId)))[0]
            ?.title,
          "visible",
        ].sort(),
      );
      expect(
        rows.find((row) => row.id === formatTaskRef(s.projectSlug, s.taskNumber + 4))
          ?.expected_goal_task_id,
      ).toBeUndefined();
      for (const number of [s.taskNumber + 1, s.taskNumber + 2, s.taskNumber + 3]) {
        const response = await callTool(token, "list_tasks", {
          related_task_id: formatTaskRef(s.projectSlug, number),
        });
        expect(getText(response)).toMatch(/related task not found/i);
      }
      expect(rows).toHaveLength(2);
      expect(visible).toBeTruthy();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("patches a child task and emits entityRef.taskDbId", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 600,
        taskSlug: "task-600",
        coordinatorState: "working",
      });
      const childId = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: s.taskId,
        number: 601,
      });

      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 600,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 601),
        title: "Child new title",
        content: "Child new content",
        brief: "Child new brief",
      });
      expect(isErrorResponse(body)).toBe(false);
      const parsed = readCoordinationText(getText(body)) as Record<string, unknown>;
      expect(parsed).toEqual({ ok: true });

      const updated = (await db.select().from(tasks).where(eq(tasks.id, childId)).limit(1))[0];
      expect(updated?.title).toBe("Child new title");
      expect(updated?.content).toBe("Child new content");
      expect(updated?.brief).toBe("Child new brief");

      // McpToolCall event is logged on the coordinator's session task with the
      // child task's UUID in entityRef.
      const ref = await latestToolCallEntityRef(db, s.taskId, "update_task");
      expect(ref?.kind).toBe("task");
      expect(ref?.taskDbId).toBe(childId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses markdown whose mermaid diagrams do not parse, across tool families, and writes nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 610,
        taskSlug: "task-610",
        coordinatorState: "working",
      });
      const childId = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: s.taskId,
        number: 611,
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 610,
        coordinatorWire: s.coordinator.wireName,
      });
      const broken = "Intro\n\n```mermaid\nflowchart TD\n  A -->\n```\n";
      const taskCount = (await db.select({ id: tasks.id }).from(tasks)).length;

      const briefOnly = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 611),
        brief: broken,
      });
      expect(isErrorResponse(briefOnly)).toBe(true);
      expect(getText(briefOnly)).toContain(
        "`brief` has mermaid diagrams that do not parse:\n- diagram 1 (line 3): Parse error",
      );
      const [child] = await db.select().from(tasks).where(eq(tasks.id, childId));
      expect(child?.brief).not.toBe(broken);

      const created = await callTool(token, "create_task", {
        slug: "diagram-task",
        title: "Diagram task",
        content: broken,
      });
      expect(getText(created)).toContain("`content` has mermaid diagrams that do not parse");
      expect(await db.select({ id: tasks.id }).from(tasks)).toHaveLength(taskCount);

      const asked = await callTool(token, "ask_user", {
        user: "user_nobody",
        questions: [{ content: "fine" }, { content: broken }],
      });
      expect(getText(asked)).toContain(
        "`questions[1].content` has mermaid diagrams that do not parse",
      );
      expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toEqual([]);

      const plan = await callTool(token, "submit_plan", { current_plan: null, path: broken });
      expect(getText(plan)).toContain("`path` has mermaid diagrams that do not parse");
      expect(await db.select().from(plans).where(eq(plans.taskId, s.taskId))).toEqual([]);

      const todo = await callTool(token, "create_todo", { content: broken });
      expect(getText(todo)).toContain("`content` has mermaid diagrams that do not parse");
      expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toEqual([]);

      const valid = "```mermaid\nstateDiagram-v2\n  [*] --> Draft\n  Draft --> Done\n```\n";
      const accepted = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 611),
        brief: valid,
      });
      expect(isErrorResponse(accepted)).toBe(false);
      const [updated] = await db.select().from(tasks).where(eq(tasks.id, childId));
      expect(updated?.brief).toBe(valid);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("patches a transitive descendant (grandchild) task — related-of-related is related", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 660,
        taskSlug: "task-660",
        coordinatorState: "working",
      });
      // Direct child of the coordinator's task …
      const childId = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: s.taskId,
        number: 661,
      });
      // … and a grandchild the child itself created (relatedTaskId → the child).
      const grandchildId = await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: childId,
        number: 662,
      });

      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 660,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 662),
        title: "Grandchild new title",
      });
      expect(isErrorResponse(body)).toBe(false);

      const updated = (await db.select().from(tasks).where(eq(tasks.id, grandchildId)).limit(1))[0];
      expect(updated?.title).toBe("Grandchild new title");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects updating the current task (out of scope)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 610,
        taskSlug: "task-610",
        // Current task in `created` would still fail because the scope check
        // (relatedTaskId === session.taskId) excludes the task itself.
        taskStatus: "created",
        coordinatorState: "working",
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 610,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 610),
        title: "Should not apply",
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toMatch(/task not found/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects an unrelated same-project task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 620,
        taskSlug: "task-620",
        coordinatorState: "working",
      });
      // Unrelated task: same project, but no relatedTaskId pointing to current task.
      await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: null,
        number: 621,
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 620,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 621),
        title: "Should not apply",
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toMatch(/task not found/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects when target child status is not `created`", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 630,
        taskSlug: "task-630",
        coordinatorState: "working",
      });
      await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: s.taskId,
        number: 631,
        status: "planning",
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 630,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 631),
        title: "Should not apply",
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toMatch(/setup/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects when no fields are provided", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 640,
        taskSlug: "task-640",
        coordinatorState: "working",
      });
      await insertChildTask(db, {
        projectId: s.projectId,
        userId: s.userId,
        relatedTaskId: s.taskId,
        number: 641,
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 640,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 641),
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toMatch(/no fields to update/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a malformed task_id", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 645,
        taskSlug: "task-645",
        coordinatorState: "working",
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 645,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "update_task", {
        task_id: "not_a_task",
        title: "x",
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toMatch(/invalid task_id/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a manager-kind task even when it lives in the same project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 647,
        taskSlug: "task-647",
        coordinatorState: "working",
      });
      // Insert a manager-kind task pointing relatedTaskId at the current task,
      // which would otherwise pass the scope check. The kind discriminator must
      // still reject it.
      const mgrId = ulid();
      await db.insert(tasks).values(
        withTaskExecutionPolicy({
          id: mgrId,
          projectId: s.projectId,
          number: 648,
          slug: "mgr-648",
          title: "Manager-kind sibling",
          content: "",
          requirePlanApproval: false,
          createdBy: s.userId,
          relatedTaskId: s.taskId,
          kind: "manager",
        }),
      );
      await seedTaskOwners(db);
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 647,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 648),
        title: "Should not apply",
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toMatch(/task not found/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a task in a different project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 650,
        taskSlug: "task-650",
        coordinatorState: "working",
      });
      // Second project belonging to the same account; task there gets number=651.
      const otherProjectId = ulid();
      await db.insert(projects).values({
        id: otherProjectId,
        slug: `other-${otherProjectId.slice(0, 6).toLowerCase()}`,
        accountId: s.accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: s.accountId, projectId: otherProjectId },
        { repoUrl: "https://github.com/o/other", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: s.accountId,
        projectId: otherProjectId,
        plaintext: "t",
      });
      await insertChildTask(db, {
        projectId: otherProjectId,
        userId: s.userId,
        relatedTaskId: null,
        number: 651,
      });
      const token = await mintCoordinatorToken({
        projectId: s.projectId,
        taskNumber: 650,
        coordinatorWire: s.coordinator.wireName,
      });
      const body = await callTool(token, "update_task", {
        task_id: formatTaskRef(s.projectSlug, 651),
        title: "x",
      });
      expect(isErrorResponse(body)).toBe(true);
      expect(getText(body)).toMatch(/task not found/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
