import { readTaskText, readCoordinationText } from "../helpers/mcp-text";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { formatTaskRef, parseUncRef } from "@/lib/unc-ref";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse loose JSON-RPC shapes */
import { describe, expect, it, beforeEach } from "vitest";
import { ulid } from "ulid";
import { and, desc, eq } from "drizzle-orm";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { generatePat } from "@/server/mcp/pat";
import {
  ensureManagerTask,
  insertClientMcpManagerAgent,
} from "@/server/engine/manager-provisioning";
import {
  accounts,
  events,
  members,
  projects,
  roles,
  tasks,
  userApiTokens,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  installLegacyTaskStatusPreset,
  type NonCreatedTaskStatus,
} from "../helpers/task-state-preset";

beforeEach(() => {
  process.env.VITEST = "true";
});

async function insertTaskWithState(
  db: TestDb,
  task: Omit<typeof tasks.$inferInsert, "executionPolicy">,
  requestedStatus: "created" | NonCreatedTaskStatus = "created",
): Promise<void> {
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      ...task,
      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:task-shapes:${task.id}`,
    ingress: "mcp_agent",

    receipt: {
      scope: "project",
      scopeId: {
        ...task,
        deliveryCode: "required",
        resultRequirement: "required",
      }.projectId,
    },
  });
  if (requestedStatus !== "created") {
    await installLegacyTaskStatusPreset(db, task.id, requestedStatus);
  }
}

interface McpTextContent {
  type: string;
  text: string;
}

interface McpToolResponse {
  result?: { content: McpTextContent[]; isError?: boolean };
  error?: { message: string };
}

type ToolArgs = Record<string, unknown>;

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

interface ManagerScaffold {
  accountId: string;
  userId: string;
  projectId: string;
  projectSlug: string;
  managerTaskId: string;
  workflowId: string;
  workflowName: string;
  rawToken: string;
}

async function scaffoldManagerWithPat(db: TestDb): Promise<ManagerScaffold> {
  const accountId = ulid();
  const userId = ulid();
  const projectId = ulid();
  const coordRoleId = ulid();
  const workflowId = ulid();
  const workflowName = "W";

  await db.insert(accounts).values({
    id: accountId,
    slug: `acct-${accountId.slice(0, 6).toLowerCase()}`,
    createdAt: new Date(),
  });
  await db.insert(users).values({
    id: userId,
    name: "testuser",
    email: `u-${userId.slice(0, 6)}@test.local`,
  });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });
  const projectSlug = `proj-${accountId.slice(0, 6).toLowerCase()}`;
  await db.insert(projects).values({
    id: projectId,
    slug: projectSlug,
    accountId,
    repoUrl: "https://github.com/o/r",
    defaultBranch: "main",
    gitProvider: "github",
  });
  await provisionTestAccountKeys(db, accountId);
  await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });
  await db.insert(roles).values({
    id: coordRoleId,
    projectId,
    name: "coordinator",
    description: "Coordinator",
    systemPrompt: "c",
    agent: { type: "claude", model: "sonnet" },
  });
  await db.insert(workflows).values({
    id: workflowId,
    projectId,
    name: workflowName,
    coordinatorRoleId: coordRoleId,
  });
  await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });

  const managerTask = await ensureManagerTask(db, { userId, projectId });
  const agent = await insertClientMcpManagerAgent(db, {
    taskId: managerTask.id,
    roleId: coordRoleId,
    agentConfig: { type: "claude", model: "none" },
  });

  const pat = generatePat();
  await db.insert(userApiTokens).values({
    id: ulid(),
    userId,
    accountId,
    projectId,
    agentId: agent.id,
    label: "Test PAT",
    tokenPrefix: pat.prefix,
    tokenLastFour: pat.lastFour,
    tokenHash: pat.hash,
  });

  return {
    accountId,
    userId,
    projectId,
    projectSlug,
    managerTaskId: managerTask.id,
    workflowId,
    workflowName,
    rawToken: pat.raw,
  };
}

interface TaskRefPayload {
  type: "McpToolCall";
  tool: string;
  args: string;
  entityRef?: { kind: string; taskDbId?: string; planId?: string };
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

/* ————————————————————————————————————————————————————————————————————————— */
/*  Manager: list_tasks slim shape                                          */
/* ————————————————————————————————————————————————————————————————————————— */

describe("manager list_tasks slim row shape", () => {
  it("rows include id/status/title/slug + has_brief (drop content/brief); paginates with limit/offset (merged)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);

      // variant: rows include id/status/title/slug + has_brief; drop content/brief
      // Task without brief
      await insertTaskWithState(db, {
        id: ulid(),
        projectId: m.projectId,
        number: 200,
        slug: "no-brief",
        title: "No brief",
        content: "C1",
        requirePlanApproval: false,
        createdBy: m.userId,
        kind: "regular",
      });
      // Task with brief
      await insertTaskWithState(db, {
        id: ulid(),
        projectId: m.projectId,
        number: 201,
        slug: "has-brief",
        title: "With brief",
        integrationProvenance: {
          title: [
            { text: "With ", trusted: true },
            { text: "brief", trusted: false },
          ],
        },
        content: "C2",
        brief: "Some brief",
        requirePlanApproval: false,
        createdBy: m.userId,
        kind: "regular",
      });

      const body = await callTool(m.rawToken, "list_tasks");
      const parsed = readTaskText(getText(body)) as {
        tasks: Record<string, unknown>[];
      };
      const noBrief = parsed.tasks.find((t) => t.id === formatTaskRef(m.projectSlug, 200));
      const withBrief = parsed.tasks.find((t) => t.id === formatTaskRef(m.projectSlug, 201));
      expect(noBrief).toBeDefined();
      expect(withBrief).toBeDefined();
      // Slim: must not contain content/brief
      expect(noBrief).not.toHaveProperty("content");
      expect(noBrief).not.toHaveProperty("brief");
      expect(withBrief).not.toHaveProperty("content");
      expect(withBrief).not.toHaveProperty("brief");
      // has_brief flag only when brief present
      expect(noBrief).not.toHaveProperty("has_brief");
      expect(withBrief).toHaveProperty("has_brief", true);
      // Slug present
      expect(noBrief).toHaveProperty("slug", "no-brief");
      expect(withBrief).toHaveProperty("slug", "has-brief");
      expect(String(withBrief?.title)).toContain("<<<external-data");
      expect(String(withBrief?.title)).not.toContain("UNTRUSTED external data");
      expect(getText(body).match(/UNTRUSTED external data/g)).toHaveLength(1);
      expect(noBrief).toHaveProperty("title", "No brief");

      // variant: rows carry the compact status and no composite state
      expect(noBrief).toHaveProperty("status", "created");
      expect(noBrief).not.toHaveProperty("state");
      await insertTaskWithState(
        db,
        {
          id: ulid(),
          projectId: m.projectId,
          number: 202,
          slug: "done",
          title: "Done",
          content: "C3",
          requirePlanApproval: false,
          createdBy: m.userId,
          kind: "regular",
        },
        "completed",
      );
      const completed = readTaskText(
        getText(await callTool(m.rawToken, "list_tasks", { status: ["completed"] })),
      ) as { tasks: { id: string; status: string }[] };
      expect(completed.tasks).toEqual([
        expect.objectContaining({ id: formatTaskRef(m.projectSlug, 202), status: "completed" }),
      ]);
      const created = readTaskText(
        getText(await callTool(m.rawToken, "list_tasks", { status: ["created", "failed"] })),
      ) as { tasks: { id: string }[] };
      expect(created.tasks.map((task) => task.id)).toEqual([
        formatTaskRef(m.projectSlug, 201),
        formatTaskRef(m.projectSlug, 200),
      ]);

      for (const rejected of [
        { phase: ["plan"] },
        { queued: true },
        { status: ["bogus"] },
        { status: ["dormant"] },
      ]) {
        const body = await callTool(m.rawToken, "list_tasks", rejected);
        expect(body.result?.isError ?? body.error !== undefined).toBe(true);
      }

      // variant: paginates with limit/offset and reports has_more + next_offset
      // Insert 5 more regular tasks: numbers 300..304 (304 is newest, listed first).
      for (let i = 0; i < 5; i++) {
        await insertTaskWithState(db, {
          id: ulid(),
          projectId: m.projectId,
          number: 300 + i,
          slug: `pg-${String(i)}`,
          title: `Page ${String(i)}`,
          content: "C",
          requirePlanApproval: false,
          createdBy: m.userId,
          kind: "regular",
        });
      }

      // Page 1: limit 2 → rows for 304, 303; has_more true; next_offset 2.
      const p1 = readTaskText(
        getText(await callTool(m.rawToken, "list_tasks", { limit: 2, offset: 0 })),
      ) as { tasks: { id: string }[]; has_more: boolean; next_offset?: number };
      expect(p1.tasks).toHaveLength(2);
      expect(p1.tasks[0]?.id).toBe(formatTaskRef(m.projectSlug, 304));
      expect(p1.tasks[1]?.id).toBe(formatTaskRef(m.projectSlug, 303));
      expect(p1.has_more).toBe(true);
      expect(p1.next_offset).toBe(2);

      // Last page (offset 7, limit 2): only task 200 remains (the oldest of
      // all 8 tasks seeded above); has_more false; no next_offset.
      const p4 = readTaskText(
        getText(await callTool(m.rawToken, "list_tasks", { limit: 2, offset: 7 })),
      ) as { tasks: { id: string }[]; has_more: boolean; next_offset?: number };
      expect(p4.tasks).toHaveLength(1);
      expect(p4.tasks[0]?.id).toBe(formatTaskRef(m.projectSlug, 200));
      expect(p4.has_more).toBe(false);
      expect(p4).not.toHaveProperty("next_offset");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/* ————————————————————————————————————————————————————————————————————————— */
/*  Manager: get_task plain-text                                            */
/* ————————————————————————————————————————————————————————————————————————— */

describe("manager mutation wire shapes (no UUID/ULID leak)", () => {
  it("create/update/cancel/restore_task + create_memory_kind wire shapes and entityRef events (merged)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);

      // variant: create_task returns { id } only and emits entityRef.taskDbId
      const createBody = await callTool(m.rawToken, "create_task", {
        slug: "child",
        title: "Child task",
        content: "Do it",
        workflow: m.workflowName,
      });
      const createParsed = readCoordinationText(getText(createBody)) as Record<string, unknown>;
      // Wire shape: id only
      expect(Object.keys(createParsed).sort()).toEqual(["id"]);
      expect(typeof createParsed.id).toBe("string");
      const wire = createParsed.id as string;
      // Resolve created task UUID for cross-check
      const createdTaskRef = parseUncRef(wire);
      if (createdTaskRef?.kind !== "task") throw new Error("create_task returned an invalid ref");
      const num = createdTaskRef.taskNumber;
      const createdRow = (
        await db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.projectId, m.projectId), eq(tasks.number, num)))
          .limit(1)
      )[0];
      expect(createdRow?.id).toBeDefined();
      // The McpToolCall event was logged on the manager task (session.taskId).
      const createRef = await latestToolCallEntityRef(db, m.managerTaskId, "create_task");
      expect(createRef?.kind).toBe("task");
      expect(createRef?.taskDbId).toBe(createdRow?.id);

      // variant: update_task returns { ok: true } and emits entityRef.taskDbId
      const updateTaskId = ulid();
      await insertTaskWithState(db, {
        id: updateTaskId,
        projectId: m.projectId,
        number: 400,
        slug: "edit-me",
        title: "Old",
        content: "Old",
        requirePlanApproval: false,
        createdBy: m.userId,
        kind: "regular",
      });
      const updateBody = await callTool(m.rawToken, "update_task", {
        task_id: formatTaskRef(m.projectSlug, 400),
        title: "New",
      });
      const updateParsed = readCoordinationText(getText(updateBody)) as Record<string, unknown>;
      expect(updateParsed).toEqual({ ok: true });
      const updateRef = await latestToolCallEntityRef(db, m.managerTaskId, "update_task");
      expect(updateRef?.kind).toBe("task");
      expect(updateRef?.taskDbId).toBe(updateTaskId);

      // variant: cancel_task returns { ok: true } and emits entityRef.taskDbId
      const cancelTaskId = ulid();
      await insertTaskWithState(db, {
        id: cancelTaskId,
        projectId: m.projectId,
        number: 401,
        slug: "del-me",
        title: "T",
        content: "C",
        requirePlanApproval: false,
        createdBy: m.userId,
        kind: "regular",
      });
      const cancelBody = await callTool(m.rawToken, "cancel_task", {
        task_id: formatTaskRef(m.projectSlug, 401),
      });
      const cancelParsed = readCoordinationText(getText(cancelBody)) as Record<string, unknown>;
      expect(cancelParsed).toEqual({ ok: true });
      const cancelRef = await latestToolCallEntityRef(db, m.managerTaskId, "cancel_task");
      expect(cancelRef?.kind).toBe("task");
      expect(cancelRef?.taskDbId).toBe(cancelTaskId);

      // variant: restore_task returns { ok: true } and emits entityRef.taskDbId
      const restoreTaskId = ulid();
      await insertTaskWithState(
        db,
        {
          id: restoreTaskId,
          projectId: m.projectId,
          number: 402,
          slug: "res-me",
          title: "T",
          content: "C",
          requirePlanApproval: false,
          createdBy: m.userId,
          kind: "regular",
        },
        "cancelled",
      );
      const restoreBody = await callTool(m.rawToken, "restore_task", {
        task_id: formatTaskRef(m.projectSlug, 402),
      });
      const restoreParsed = readCoordinationText(getText(restoreBody)) as Record<string, unknown>;
      expect(restoreParsed).toMatchObject({ ok: true });
      const restoredTaskRef = parseUncRef(String(restoreParsed.id));
      expect(restoredTaskRef?.kind).toBe("task");
      const restoredNumber = restoredTaskRef?.kind === "task" ? restoredTaskRef.taskNumber : 0;
      const restoreRef = await latestToolCallEntityRef(db, m.managerTaskId, "restore_task");
      expect(restoreRef?.kind).toBe("task");
      const [restoredRow] = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, m.projectId), eq(tasks.number, restoredNumber)));
      expect(restoreRef?.taskDbId).toBe(restoredRow?.id);
      expect(restoredRow?.id).not.toBe(restoreTaskId);

      // variant: create_memory_kind returns { name } only (no id)
      const memBody = await callTool(m.rawToken, "create_memory_kind", {
        name: "feature",
        description: "Feature-level memories.",
      });
      expect(getText(memBody)).toBe("feature");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

/* ————————————————————————————————————————————————————————————————————————— */
/*  Coordinator: list_tasks slim, get_task plain-text, create_task, submit_plan
/* ————————————————————————————————————————————————————————————————————————— */

describe("coordinator task tools", () => {
  // note: each variant below calls its own scaffoldTask(), which always
  // provisions a brand-new isolated project/workflow/role set (see
  // scaffoldSeq in tests/helpers/fixtures.ts) — so merging many scaffoldTask
  // calls into one DB here is safe, unlike sharing a single scaffold across
  // variants. Every session token is built with the exact taskNumber that
  // variant's own scaffoldTask() used (never relying on any default), so the
  // The sessions do not rely on buildMcpSession() to resolve the task number.
  it("list_tasks pagination plus create_task and submit_plan wire shapes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      // variant: list_tasks rows: id/status/title/slug + has_brief; drop content/brief
      const s500 = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 500,
        taskSlug: "task-500",
        coordinatorState: "working",
      });
      // Insert one extra task in the same project with a brief
      await insertTaskWithState(db, {
        id: ulid(),
        projectId: s500.projectId,
        number: 501,
        slug: "extra",
        title: "Extra",
        integrationProvenance: { title: [{ text: "Extra", trusted: false }] },
        content: "C",
        brief: "B",
        requirePlanApproval: false,
        createdBy: s500.userId,
        kind: "regular",
      });
      const token500 = await signMcpJwt(
        {
          sub: s500.coordinator.wireName,
          task: formatTaskSessionClaimForTest(500),
          projectId: s500.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body500 = await callTool(token500, "list_tasks");
      const parsed500 = readTaskText(getText(body500)) as {
        tasks: Record<string, unknown>[];
      };
      const extra = parsed500.tasks.find((t) => t.id === formatTaskRef(s500.projectSlug, 501));
      const main500 = parsed500.tasks.find((t) => t.id === formatTaskRef(s500.projectSlug, 500));
      expect(extra).toBeDefined();
      expect(main500).toBeDefined();
      expect(extra).not.toHaveProperty("content");
      expect(extra).not.toHaveProperty("brief");
      expect(extra).toHaveProperty("slug", "extra");
      expect(extra).toHaveProperty("has_brief", true);
      expect(String(extra?.title)).toContain("<<<external-data");
      expect(String(main500?.title)).not.toContain("<<<external-data");
      expect(getText(body500).match(/UNTRUSTED external data/g)).toHaveLength(1);
      expect(main500).not.toHaveProperty("has_brief");

      // variant: rows carry the compact status and no composite state
      expect(main500).toHaveProperty("status", "running");
      expect(main500).not.toHaveProperty("state");
      expect(extra).toHaveProperty("status", "created");
      const running500 = readTaskText(
        getText(await callTool(token500, "list_tasks", { status: ["running"] })),
      ) as { tasks: { id: string }[] };
      expect(running500.tasks.map((task) => task.id)).toEqual([
        formatTaskRef(s500.projectSlug, 500),
      ]);
      const created500 = readTaskText(
        getText(await callTool(token500, "list_tasks", { status: ["created", "completed"] })),
      ) as { tasks: { id: string }[] };
      expect(created500.tasks.map((task) => task.id)).toEqual([
        formatTaskRef(s500.projectSlug, 501),
      ]);
      for (const rejected of [
        { phase: ["plan"] },
        { queued: true },
        { status: ["bogus"] },
        { status: ["dormant"] },
      ]) {
        const body = await callTool(token500, "list_tasks", rejected);
        expect(body.result?.isError ?? body.error !== undefined).toBe(true);
      }

      // A foreign related pointer is omitted without hiding the visible task.
      const foreign = await scaffoldTask(db, { withWorker: false, taskNumber: 950 });
      const extraRow = await db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.projectId, s500.projectId), eq(tasks.number, 501)))
        .limit(1);
      const extraId = extraRow[0]?.id;
      if (extraId === undefined) throw new Error("extra task missing");
      await db.update(tasks).set({ relatedTaskId: foreign.taskId }).where(eq(tasks.id, extraId));
      const leaked = await callTool(token500, "list_tasks");
      expect(leaked.result?.isError).not.toBe(true);
      expect(
        readTaskText(getText(leaked)).tasks.find(
          (task) => task.id === formatTaskRef(s500.projectSlug, 501),
        ),
      ).not.toHaveProperty("expected_goal_task_id");
      expect(getText(leaked)).not.toContain(formatTaskRef(s500.projectSlug, 950));
      await db.update(tasks).set({ relatedTaskId: null }).where(eq(tasks.id, extraId));

      // variant: list_tasks paginates with limit/offset and reports has_more + next_offset
      const s600 = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 600,
        taskSlug: "task-600",
        coordinatorState: "working",
      });
      // Add extra tasks: numbers 601..604 (604 newest).
      for (let i = 1; i <= 4; i++) {
        await insertTaskWithState(db, {
          id: ulid(),
          projectId: s600.projectId,
          number: 600 + i,
          slug: `cpg-${String(i)}`,
          title: `CPage ${String(i)}`,
          content: "C",
          requirePlanApproval: false,
          createdBy: s600.userId,
          kind: "regular",
        });
      }
      const token600 = await signMcpJwt(
        {
          sub: s600.coordinator.wireName,
          task: formatTaskSessionClaimForTest(600),
          projectId: s600.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      // Page 1: limit 2 → 604, 603; has_more true; next_offset 2.
      const p1 = readTaskText(
        getText(await callTool(token600, "list_tasks", { limit: 2, offset: 0 })),
      ) as { tasks: { id: string }[]; has_more: boolean; next_offset?: number };
      expect(p1.tasks).toHaveLength(2);
      expect(p1.tasks[0]?.id).toBe(formatTaskRef(s600.projectSlug, 604));
      expect(p1.tasks[1]?.id).toBe(formatTaskRef(s600.projectSlug, 603));
      expect(p1.has_more).toBe(true);
      expect(p1.next_offset).toBe(2);

      // Final page (offset 4, limit 2): only 600 remains; has_more false; no next_offset.
      const last = readTaskText(
        getText(await callTool(token600, "list_tasks", { limit: 2, offset: 4 })),
      ) as { tasks: { id: string }[]; has_more: boolean; next_offset?: number };
      expect(last.tasks).toHaveLength(1);
      expect(last.tasks[0]?.id).toBe(formatTaskRef(s600.projectSlug, 600));
      expect(last.has_more).toBe(false);
      expect(last).not.toHaveProperty("next_offset");

      // variant: create_task returns { id } only and emits entityRef.taskDbId
      const s503 = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 503,
        taskSlug: "task-503",
        coordinatorState: "working",
      });
      const token503 = await signMcpJwt(
        {
          sub: s503.coordinator.wireName,
          task: formatTaskSessionClaimForTest(503),
          projectId: s503.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const createBody = await callTool(token503, "create_task", {
        slug: "child",
        title: "Child",
        content: "Do",
      });
      const createParsed = readCoordinationText(getText(createBody)) as Record<string, unknown>;
      expect(Object.keys(createParsed).sort()).toEqual(["id"]);
      const createWire = createParsed.id as string;
      const createdTaskRef = parseUncRef(createWire);
      if (createdTaskRef?.kind !== "task") throw new Error("create_task returned an invalid ref");
      const createNum = createdTaskRef.taskNumber;
      const createdRow = (
        await db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.projectId, s503.projectId), eq(tasks.number, createNum)))
          .limit(1)
      )[0];
      expect(createdRow?.id).toBeDefined();
      const createRef = await latestToolCallEntityRef(db, s503.taskId, "create_task");
      expect(createRef?.kind).toBe("task");
      expect(createRef?.taskDbId).toBe(createdRow?.id);

      // variant: submit_plan returns a public revision ref and emits entityRef.planId
      const s504 = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 504,
        taskSlug: "task-504",
        taskStatus: "planning",
        requirePlanApproval: true,
        coordinatorState: "working",
      });
      const token504 = await signMcpJwt(
        {
          sub: s504.coordinator.wireName,
          task: formatTaskSessionClaimForTest(504),
          projectId: s504.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const planBody = await callTool(token504, "submit_plan", {
        path: "# Plan\n\n- step 1",
        current_plan: null,
      });
      const planParsed = readCoordinationText(getText(planBody)) as Record<string, unknown>;
      expect(planParsed).toEqual({ id: `unc://${s504.projectSlug}/plan/1-1` });
      const planRef = await latestToolCallEntityRef(db, s504.taskId, "submit_plan");
      expect(planRef?.kind).toBe("plan");
      expect(typeof planRef?.planId).toBe("string");
      expect(planRef?.taskDbId).toBe(s504.taskId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
