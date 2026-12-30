import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { fixtureCodePin } from "../helpers/fixtures";
import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { attachFixtureRepository } from "../helpers/fixtures";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { readCoordinationText, readTaskText } from "../helpers/mcp-text";
import { readPresentationFields } from "../helpers/runtime-materialization";
import { observeCreation } from "../helpers/creation-publication";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";
import { formatTaskRef, parseUncRef } from "@/lib/unc-ref";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import type { LegacyTaskStatus } from "@/lib/task-state/events";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { resetUserHubForTests } from "@/server/ui/user-hub";
import { ulid } from "ulid";
import { applyUiPrefsPatch } from "@/server/ui/ui-prefs";
import { and, eq, sql } from "drizzle-orm";
import { handleMcpRequest } from "@/server/mcp/handler";
import { generatePat } from "@/server/mcp/pat";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import {
  accounts,
  agents,
  documentKinds,
  events,
  members,
  memories,
  memoryKinds,
  memoryStages,
  projects,
  roles,
  taskCardChanges,
  taskEffects,
  taskStates,
  tasks,
  todos,
  userApiTokens,
  users,
  workflowRoles,
  workflows,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import type { TestDb } from "../helpers/db";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { resolveTaskState } from "@/server/task-state/resolve";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { taskStatusSql } from "../helpers/task-lifecycle";

beforeEach(() => {
  resetUserHubForTests();
  process.env.VITEST = "true";
});

afterEach(() => {
  resetUserHubForTests();
});

interface McpTextContent {
  type: string;
  text: string;
}

interface McpToolResponse {
  result?: { content: McpTextContent[]; isError?: boolean };
  error?: { message: string };
}

type ToolArgValue =
  | string
  | number
  | boolean
  | null
  | ToolArgValue[]
  | { [key: string]: ToolArgValue };

let nextRequestId = 1;

async function callTool(
  rawToken: string,
  toolName: string,
  args: Record<string, ToolArgValue> = {},
  requestId: string | number = nextRequestId++,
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
        id: requestId,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    }),
  );
  return res.json() as Promise<McpToolResponse>;
}

function documentWrite(text: string): { result_ref: string } {
  expect(text).toMatch(/^unc:\/\/[^\n]+\/document\//u);
  return { result_ref: text };
}

function parseToolPayloadText(body: McpToolResponse): string {
  const text = body.result?.content[0]?.text;
  if (!text) throw new Error("no text content in MCP response");
  return text;
}

function isErrorResponse(body: McpToolResponse): boolean {
  return body.result?.isError === true;
}

interface ManagerScaffold {
  accountId: string;
  userId: string;
  projectId: string;
  projectSlug: string;
  managerTaskId: string;
  agentId: number;
  rawToken: string;
}

async function scaffoldManagerWithPat(
  db: TestDb,
  opts?: { secondProject?: boolean },
): Promise<ManagerScaffold> {
  const accountId = ulid();
  const userId = ulid();
  const projectId = ulid();
  const coordRoleId = ulid();
  const workflowId = ulid();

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
  });
  await attachFixtureRepository(
    db,
    { accountId: accountId, projectId: projectId },
    { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
  );
  await provisionTestAccountKeys(db, accountId);
  await seedProjectGitToken(db, { accountId: accountId, projectId: projectId, plaintext: "t" });

  await db.insert(documentKinds).values({
    id: ulid(),
    projectId,
    name: "general",
    description: "General documents.",
  });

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
    name: "W",
    coordinatorRoleId: coordRoleId,
  });
  await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });

  const managerTask = await ensureManagerTask(db, { userId, projectId });
  const agent = await seedClientMcpAgent(db, {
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

  if (opts?.secondProject) {
    // No-op: caller sets up the second project explicitly.
  }

  return {
    accountId,
    userId,
    projectId,
    projectSlug,
    managerTaskId: managerTask.id,
    agentId: agent.id,
    rawToken: pat.raw,
  };
}

async function insertRegularTask(
  db: TestDb,
  opts: {
    projectId: string;
    userId: string;
    number: number;
    slug?: string;
    status?: LegacyTaskStatus;
    title?: string;
    content?: string;
    workflowId?: string;
    brief?: string;
    goalTaskId?: string;
  },
): Promise<string> {
  const id = ulid();
  const status = opts.status ?? "created";
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      ...(opts.goalTaskId ? await fixtureCodePin(db, opts.projectId) : {}),
      id,
      projectId: opts.projectId,
      number: opts.number,
      slug: opts.slug ?? `t-${String(opts.number)}`,
      title: opts.title ?? "Original title",
      content: opts.content ?? "Original content",
      requirePlanApproval: false,
      createdBy: opts.userId,
      workflowId: opts.workflowId ?? null,
      kind: "regular",
      deliveryCode: "required",
      resultRequirement: "required",
      goalTaskId: opts.goalTaskId ?? null,
      parentTaskId: opts.goalTaskId ?? null,
      ...(opts.brief !== undefined ? { brief: opts.brief } : {}),
    }),
    commandId: `test:manager-task:${id}`,
    ingress: "mcp_agent",

    receipt: { scope: "project", scopeId: opts.projectId },
  });
  if (status !== "created") {
    await installLegacyTaskStatusPreset(db, id, status);
  }
  return id;
}

/**
 * A goal workflow named "GW" alongside the scaffold's regular "W", reusing the
 * project's existing coordinator role (the pairing under test keys off
 * `isGoalWorkflow` alone — the role set is irrelevant here).
 */
async function insertGoalWorkflow(db: TestDb, projectId: string): Promise<string> {
  const coordRows = await db
    .select({ id: roles.id })
    .from(roles)
    .where(eq(roles.projectId, projectId))
    .limit(1);
  const coordRoleId = coordRows[0]?.id;
  if (!coordRoleId) throw new Error("expected a scaffolded coordinator role");
  const workflowId = ulid();
  await db.insert(workflows).values({
    id: workflowId,
    projectId,
    name: "GW",
    coordinatorRoleId: coordRoleId,
    isGoalWorkflow: true,
  });
  await db.insert(workflowRoles).values({ workflowId, roleId: coordRoleId });
  return workflowId;
}

describe("manager task MCP tools — update_task", () => {
  it("patches title/content/brief on a created task; rejects wrong status; rejects no fields provided", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);

      // variant: patches title/content/brief on a created task
      const taskId = await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 101,
      });
      const patched = await callTool(m.rawToken, "update_task", {
        task_id: formatTaskRef(m.projectSlug, 101),
        title: "New title",
        content: "New content",
        brief: "New brief",
      });
      expect(isErrorResponse(patched)).toBe(false);
      const payload = readCoordinationText(parseToolPayloadText(patched)) as Record<
        string,
        boolean
      >;
      expect(payload).toEqual({ ok: true });
      const updated = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      expect(updated?.title).toBe("New title");
      expect(updated?.content).toBe("New content");
      expect(updated?.brief).toBe("New brief");

      // variant: rejects when status is not `created`
      await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 102,
        status: "planning",
      });
      const wrongStatus = await callTool(m.rawToken, "update_task", {
        task_id: formatTaskRef(m.projectSlug, 102),
        title: "Should not apply",
      });
      expect(isErrorResponse(wrongStatus)).toBe(true);
      expect(wrongStatus.result?.content[0]?.text ?? "").toMatch(/setup/i);

      // variant: rejects when no fields are provided
      await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 104,
      });
      const noFields = await callTool(m.rawToken, "update_task", {
        task_id: formatTaskRef(m.projectSlug, 104),
      });
      expect(isErrorResponse(noFields)).toBe(true);
      expect(noFields.result?.content[0]?.text ?? "").toMatch(/no fields to update/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: cross-project IDOR check kept isolated per rule 5.
  it("rejects task from a different project", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);

      const otherProjectId = ulid();
      await db.insert(projects).values({
        id: otherProjectId,
        slug: `other-${otherProjectId.slice(0, 6).toLowerCase()}`,
        accountId: m.accountId,
      });
      await attachFixtureRepository(
        db,
        { accountId: m.accountId, projectId: otherProjectId },
        { repoUrl: "https://github.com/o/other", defaultBranch: "main", forgeRepoId: "123" },
      );
      await seedProjectGitToken(db, {
        accountId: m.accountId,
        projectId: otherProjectId,
        plaintext: "t",
      });
      await insertRegularTask(db, {
        projectId: otherProjectId,
        userId: m.userId,
        number: 103,
      });

      const body = await callTool(m.rawToken, "update_task", {
        task_id: formatTaskRef(m.projectSlug, 103),
        title: "x",
      });
      expect(isErrorResponse(body)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: kind-gating (manager task rejection) kept isolated per rule 5.
  it("rejects manager-kind tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);
      const mgrRows = await db
        .select({ number: tasks.number })
        .from(tasks)
        .where(eq(tasks.id, m.managerTaskId))
        .limit(1);
      const mgrNumber = mgrRows[0]?.number ?? 0;

      const body = await callTool(m.rawToken, "update_task", {
        task_id: formatTaskRef(m.projectSlug, mgrNumber),
        title: "x",
      });
      expect(isErrorResponse(body)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager task MCP tools — cancel_task", () => {
  it("flips status to cancelled and logs an event; rejects when status is not `created`", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);

      // variant: flips status to cancelled and logs an event
      const taskId = await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 110,
      });
      const requestId = `cancel-${crypto.randomUUID()}`;
      const body = await callTool(
        m.rawToken,
        "cancel_task",
        { task_id: formatTaskRef(m.projectSlug, 110) },
        requestId,
      );
      expect(isErrorResponse(body)).toBe(false);
      const after = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      expect(await readTaskStatus(db, after?.id)).toBe("cancelled");
      const evRows = await db.select().from(events).where(eq(events.taskId, taskId));
      const statusEvents = evRows.filter((e) => e.eventType === "TaskCancelled");
      expect(statusEvents.length).toBeGreaterThanOrEqual(1);
      const replay = await callTool(
        m.rawToken,
        "cancel_task",
        { task_id: formatTaskRef(m.projectSlug, 110) },
        requestId,
      );
      expect(isErrorResponse(replay)).toBe(false);
      expect(
        (await db.select().from(events).where(eq(events.taskId, taskId))).filter(
          (event) => event.eventType === "TaskCancelled",
        ),
      ).toHaveLength(statusEvents.length);

      // variant: rejects when status is not `created`
      const runningId = await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 111,
        status: "running",
      });
      const wrongStatus = await callTool(m.rawToken, "cancel_task", {
        task_id: formatTaskRef(m.projectSlug, 111),
      });
      expect(isErrorResponse(wrongStatus)).toBe(true);
      const refusal = parseToolPayloadText(wrongStatus);
      expect(refusal).toContain(`Task ${formatTaskRef(m.projectSlug, 111)} cannot be cancelled`);
      expect(refusal).toContain("required: setup");
      expect(refusal).not.toContain(runningId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  // note: kind-gating (manager task rejection) kept isolated per rule 5.
  it("rejects manager-kind tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);
      const mgrRows = await db
        .select({ number: tasks.number })
        .from(tasks)
        .where(eq(tasks.id, m.managerTaskId))
        .limit(1);
      const mgrNumber = mgrRows[0]?.number ?? 0;

      const body = await callTool(m.rawToken, "cancel_task", {
        task_id: formatTaskRef(m.projectSlug, mgrNumber),
      });
      expect(isErrorResponse(body)).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

// `cancel_task` cancels a `created` task, and a goal is operable here.
// A goal moved back to `created` from the UI can still own children + a queue, so
// this cancel cascades like every other.
describe("manager task MCP tools — cancel_task goal cascade", () => {
  it("cancels a created goal's children and halts its queue; discards staged memories without deleting shared knowledge", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);

      // variant: cancels a created goal's children and halts its queue
      const goalId = await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 140,
        status: "created",
      });
      await updateTaskPolicy(db, goalId, { kind: "goal" });

      const childId = await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 141,
        status: "created",
        goalTaskId: goalId,
      });

      const body = await callTool(m.rawToken, "cancel_task", {
        task_id: formatTaskRef(m.projectSlug, 140),
      });
      expect(isErrorResponse(body)).toBe(false);
      await runEffectSweep(db, { kinds: ["goal_cascade"] });

      expect(
        await readTaskStatus(
          db,
          (await db.select().from(tasks).where(eq(tasks.id, goalId)).limit(1))[0]?.id,
        ),
      ).toBe("cancelled");
      const child = (await db.select().from(tasks).where(eq(tasks.id, childId)).limit(1))[0];
      expect(await readTaskStatus(db, child?.id)).toBe("cancelled");

      expect(await db.select().from(taskEffects).where(eq(taskEffects.taskId, goalId))).toEqual(
        expect.arrayContaining([expect.objectContaining({ effectKind: "goal_cascade" })]),
      );

      // Shared knowledge survives cancellation; private goal proposals are discarded.
      const goalId2 = await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 142,
        status: "created",
      });
      await updateTaskPolicy(db, goalId2, { kind: "goal" });

      const kindId = ulid();
      await db.insert(memoryKinds).values({
        id: kindId,
        projectId: m.projectId,
        name: "general",
        description: "General",
      });
      const sharedId = ulid();
      await db.insert(memories).values({
        id: sharedId,
        projectId: m.projectId,
        seq: 1,
        description: "shared knowledge",
        kindId,
        content: "shared content",
        visibility: MEMORY_VISIBILITY_ALL,
      });

      const stageId = ulid();
      await db.insert(memoryStages).values({
        id: stageId,
        projectId: m.projectId,
        ownerTaskId: goalId2,
        cycle: 1,
        seq: 2,
        op: "create",
        baseKind: "none",
        description: "Private goal knowledge",
        kindId,
        content: "Unpublished goal content",
      });

      const body2 = await callTool(m.rawToken, "cancel_task", {
        task_id: formatTaskRef(m.projectSlug, 142),
      });
      expect(isErrorResponse(body2)).toBe(false);
      await runEffectSweep(db, { kinds: ["memory_stage_discard"] });
      expect(await db.select().from(memories).where(eq(memories.id, sharedId))).toEqual([
        expect.objectContaining({ description: "shared knowledge", content: "shared content" }),
      ]);
      expect(await db.select().from(memoryStages).where(eq(memoryStages.id, stageId))).toEqual([
        expect.objectContaining({ status: "discarded" }),
      ]);
      expect(
        await readTaskStatus(
          db,
          (await db.select().from(tasks).where(eq(tasks.id, goalId2)).limit(1))[0]?.id,
        ),
      ).toBe("cancelled");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager memory kinds", () => {
  it("uses the same description bound for create and update and reports duplicate names", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);
      const name = "architecture";
      const description = "d".repeat(500);
      const create = (description: string) =>
        callTool(m.rawToken, "create_memory_kind", { name, description });
      const update = (description: string) =>
        callTool(m.rawToken, "update_memory_kind", { name, description });
      expect(isErrorResponse(await create(description + "x"))).toBe(true);
      expect(isErrorResponse(await create(description))).toBe(false);
      const duplicate = await create("Not a replacement");
      expect(isErrorResponse(duplicate)).toBe(true);
      expect(parseToolPayloadText(duplicate)).toContain(`"${name}" already exists`);
      expect(isErrorResponse(await update(description + "x"))).toBe(true);
      expect(isErrorResponse(await update("a".repeat(500)))).toBe(false);
      const rows = await db
        .select()
        .from(memoryKinds)
        .where(and(eq(memoryKinds.projectId, m.projectId), eq(memoryKinds.name, name)));
      expect(rows).toMatchObject([{ name, description: "a".repeat(500) }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports references, not unrelated write failures, when deleting a memory kind", async () => {
    const { db, pglite } = await createTestDatabase({ fresh: true });
    try {
      const m = await scaffoldManagerWithPat(db);
      const name = "architecture";
      const kindId = ulid();
      const memoryId = ulid();
      await db
        .insert(memoryKinds)
        .values({ id: kindId, projectId: m.projectId, name, description: "Diagrams" });
      await db.insert(memories).values({
        id: memoryId,
        projectId: m.projectId,
        seq: 1,
        kindId,
        description: "System layout",
        content: "A diagram of the system.",
        visibility: MEMORY_VISIBILITY_ALL,
      });
      const remove = () => callTool(m.rawToken, "delete_memory_kind", { name });
      const referenced = await remove();
      expect(isErrorResponse(referenced)).toBe(true);
      expect(parseToolPayloadText(referenced)).toContain("memories still reference it");

      await db.delete(memories).where(eq(memories.id, memoryId));
      await db.execute(sql`
        CREATE FUNCTION refuse_kind_delete() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          RAISE EXCEPTION 'injected database failure';
        END; $$
      `);
      await db.execute(sql`
        CREATE TRIGGER refuse_kind_delete BEFORE DELETE ON memory_kinds
        FOR EACH ROW EXECUTE FUNCTION refuse_kind_delete()
      `);
      const failed = await remove();
      expect(isErrorResponse(failed)).toBe(true);
      expect(parseToolPayloadText(failed)).not.toContain("memories still reference it");
      await db.execute(sql`DROP TRIGGER refuse_kind_delete ON memory_kinds`);
      expect(isErrorResponse(await remove())).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager task MCP tools — fill_task_details", () => {
  it("fills title/content leaving slug unchanged; ignores a stale slug arg; rejects tasks with no brief", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);

      // variant: fills title/content but leaves the slug set at creation unchanged
      const taskId = await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 130,
        slug: "original-slug",
        title: "",
        content: "",
        brief: "A brief description of the work",
      });
      const body = await callTool(m.rawToken, "fill_task_details", {
        task_id: formatTaskRef(m.projectSlug, 130),
        title: "Filled title",
        content: "Filled content",
      });
      expect(isErrorResponse(body)).toBe(false);
      const payload = readCoordinationText(parseToolPayloadText(body)) as {
        ok: boolean;
        title?: string;
        slug?: string;
      };
      expect(payload).toEqual({ ok: true, title: "Filled title" });
      // slug is not part of the tool's response shape any more.
      expect(payload.slug).toBeUndefined();
      const updated = (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0];
      expect(updated?.title).toBe("Filled title");
      expect(updated?.content).toBe("Filled content");
      // The slug set at task-creation time must be unchanged.
      expect(updated?.slug).toBe("original-slug");

      // variant: rejects a slug argument if a caller still sends one
      // The tool's input schema no longer declares `slug`, and every MCP input
      // schema is a `z.strictObject` — so a stale client is TOLD the key is
      // gone rather than watching a rename it asked for quietly not happen.
      // The row is untouched either way; the difference is whether the caller
      // can tell. See `closeToolSchemas` in `server/mcp/register-tools.ts`.
      const taskId2 = await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 131,
        slug: "keep-me",
        brief: "A brief description of the work",
      });
      const body2 = await callTool(m.rawToken, "fill_task_details", {
        task_id: formatTaskRef(m.projectSlug, 131),
        title: "New title",
        content: "New content",
        slug: "attempted-override",
      });
      const complaint = body2.result?.content[0]?.text ?? "";
      expect(complaint).toContain("Unrecognized key");
      expect(complaint).toContain("slug");
      const updated2 = (await db.select().from(tasks).where(eq(tasks.id, taskId2)).limit(1))[0];
      expect(updated2?.slug).toBe("keep-me");
      expect(updated2?.title).not.toBe("New title");

      // variant: rejects tasks with no brief
      await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 132,
      });
      const body3 = await callTool(m.rawToken, "fill_task_details", {
        task_id: formatTaskRef(m.projectSlug, 132),
        title: "New title",
        content: "New content",
      });
      expect(isErrorResponse(body3)).toBe(true);
      expect(body3.result?.content[0]?.text ?? "").toMatch(/no brief/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager task MCP tools — create_task", () => {
  it("replays current and legacy manager receipts after the last remote retires", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);
      const remote = await defaultProjectRemote(db, m);
      if (!remote) throw new Error("Missing Git fixture repository");
      const input = { slug: "pin-replay", title: "Pinned", content: "Work", workflow: "W" };
      const create = (title = input.title) =>
        callTool(m.rawToken, "create_task", { ...input, title }, 712);
      const first = await create();
      expect(isErrorResponse(first)).toBe(false);
      const [row] = await db.select().from(tasks).where(eq(tasks.slug, input.slug));
      const task = must(row, "manager draft");
      expect(task).toMatchObject({ remoteId: remote.id, deliveryCode: "required" });
      await db.transaction(async (tx) => {
        await retireProjectRemote(tx, remote, "retiring");
        await retireProjectRemote(tx, remote, "retired");
      });
      expect((await create()).result).toEqual(first.result);

      const legacyHash = hashTaskStatePayload({
        kind: "create_task",
        ingress: "mcp_agent",
        task: {
          projectId: m.projectId,
          slug: input.slug,
          title: input.title,
          content: input.content,
          kind: "regular",
          deliveryCode: "required",
          resultRequirement: "required",
          workflowId: task.workflowId,
          requirePlanApproval: true,
          createdBy: task.createdBy,
        },
      });
      expect(task.creationRequestHash).not.toBe(legacyHash);
      await db.update(tasks).set({ creationRequestHash: legacyHash }).where(eq(tasks.id, task.id));
      expect((await create()).result).toEqual(first.result);
      expect(isErrorResponse(await create("Changed"))).toBe(true);
      expect(await db.select().from(tasks).where(eq(tasks.slug, input.slug))).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies the creator's preferred validation effort and replays it after the preference changes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);
      const [workflow] = await db
        .select({ id: workflows.id })
        .from(workflows)
        .where(eq(workflows.projectId, m.projectId));
      const validatorRoleId = ulid();
      await db.insert(roles).values({
        id: validatorRoleId,
        projectId: m.projectId,
        name: "validator",
        description: "Validator",
        systemPrompt: "v",
        agent: { type: "claude", model: "sonnet" },
        isValidator: true,
      });
      await db
        .insert(workflowRoles)
        .values({ workflowId: must(workflow, "workflow").id, roleId: validatorRoleId });
      await applyUiPrefsPatch(db, m.userId, { validationEffort: "medium" });
      const input = {
        slug: "preferred-effort",
        title: "Preferred",
        content: "Work",
        workflow: "W",
      };
      const first = await callTool(m.rawToken, "create_task", input, 711);
      expect(isErrorResponse(first)).toBe(false);
      const [created] = await db.select().from(tasks).where(eq(tasks.slug, input.slug));
      expect(created?.validationEffort).toBe("medium");
      await applyUiPrefsPatch(db, m.userId, { validationEffort: "full" });
      const replay = await callTool(m.rawToken, "create_task", input, 711);
      expect(isErrorResponse(replay)).toBe(false);
      const rows = await db.select().from(tasks).where(eq(tasks.slug, input.slug));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.validationEffort).toBe("medium");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("publishes task creation once and never exposes PAT-host cards on MCP replay", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);
      const [member] = await db.select().from(members).where(eq(members.userId, m.userId));
      const observed = observeCreation({
        membershipId: must(member, "member").id,
        userId: m.userId,
        accountId: m.accountId,
        projectId: m.projectId,
      });
      const input = {
        slug: "published-manager-task",
        title: "Published task",
        content: "Work",
        workflow: "W",
      };
      const first = await callTool(m.rawToken, "create_task", input, 702);
      expect(isErrorResponse(first)).toBe(false);
      const [created] = await db.select().from(tasks).where(eq(tasks.slug, input.slug));
      const task = must(created, "created task");
      observed.expectCreated(task.id, [m.projectId]);
      observed.clear();
      const replay = await callTool(m.rawToken, "create_task", input, 702);
      expect(isErrorResponse(replay)).toBe(false);
      observed.expectNoCreation(task.id);
      expect(
        observed.signals.some(
          (signal) => signal.type === "taskCardChanged" && signal.taskId === m.managerTaskId,
        ),
      ).toBe(false);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("replays creation after a contained postcommit publication failure with one card version", async () => {
    const { db, pglite } = await createTestDatabase();
    const userSignals = await import("@/server/engine/user-signals");
    const publish = userSignals.publishCommittedTaskMutation;
    const taskPublish = vi.spyOn(userSignals, "publishCommittedTaskMutation");
    try {
      const m = await scaffoldManagerWithPat(db);
      const [member] = await db.select().from(members).where(eq(members.userId, m.userId));
      const observed = observeCreation({
        membershipId: must(member, "member").id,
        userId: m.userId,
        accountId: m.accountId,
      });
      const input = {
        slug: "receipt-scheduled-task",
        title: "Receipt scheduled task",
        content: "Run exactly once",
        workflow: "W",
      };
      const requestId = 701;

      taskPublish.mockImplementation(async (...args) => {
        await publish(...args);
        if (args[1].signals.some((signal) => signal.tag === "taskListChanged")) {
          throw new Error("injected response loss after commit");
        }
      });
      const afterCommit = await callTool(m.rawToken, "create_task", input, requestId);
      // Publication failures cannot turn a committed creation into a failed command.
      expect(isErrorResponse(afterCommit)).toBe(false);

      const [committed] = await db.select().from(tasks).where(eq(tasks.slug, input.slug));
      expect(committed).toMatchObject({});
      const committedCards = await db
        .select()
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, committed?.id ?? ""));
      expect(committedCards).toHaveLength(1);
      expect(committed?.cardChangeSeq).toBe(committedCards[0]?.cardChangeSeq);

      observed.expectCreated(must(committed, "created task").id, [m.projectId]);
      observed.clear();
      taskPublish.mockRestore();
      const replay = await callTool(m.rawToken, "create_task", input, requestId);
      expect(isErrorResponse(replay)).toBe(false);
      expect(await db.select().from(tasks).where(eq(tasks.slug, input.slug))).toHaveLength(1);
      expect(
        await db
          .select()
          .from(taskCardChanges)
          .where(eq(taskCardChanges.taskId, committed?.id ?? "")),
      ).toHaveLength(1);
      observed.expectNoCreation(must(committed, "created task").id);
      observed.stop();
    } finally {
      taskPublish.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("derives collab kind and answer deliverable from the workflow", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);
      await db
        .update(workflows)
        .set({ isCollabWorkflow: true })
        .where(eq(workflows.projectId, m.projectId));
      const body = await callTool(m.rawToken, "create_task", {
        slug: "collab-task",
        title: "Collab task",
        content: "Facilitate",
        workflow: "W",
      });
      expect(isErrorResponse(body)).toBe(false);
      const [created] = await db
        .select({
          id: tasks.id,
          status: taskStatusSql,
          kind: tasks.kind,
          deliveryCode: tasks.deliveryCode,
          requirePlanApproval: tasks.requirePlanApproval,
        })
        .from(tasks)
        .where(eq(tasks.slug, "collab-task"));
      expect(created).toEqual({
        id: created?.id,
        status: "created",
        kind: "collab",
        deliveryCode: "not_required",
        requirePlanApproval: false,
      });
      expect(created?.id).toEqual(expect.any(String));
      const state = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, created?.id ?? ""));
      expect(state).toHaveLength(1);
      expect(state[0]).toMatchObject({
        lifecycleVersion: 1,
        cycle: 1,
        phase: "setup",
      });
      const [createdIdentity] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, created?.id ?? ""));
      expect(createdIdentity).toMatchObject({
        creationCommandScope: "task",
        creationCommandScopeId: m.managerTaskId,
      });
      expect(typeof createdIdentity?.creationCommandId).toBe("string");
      expect(typeof createdIdentity?.creationRequestHash).toBe("string");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("defaults regular tasks to answer on repo-less projects and refuses repo-less goals", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);
      await insertGoalWorkflow(db, m.projectId);
      await db.transaction(async (tx) => {
        const remote = await defaultProjectRemote(tx, m);
        if (!remote) throw new Error("Missing Git fixture repository");
        await retireProjectRemote(tx, remote, "retiring");
        await retireProjectRemote(tx, remote, "retired");
      });

      const regular = await callTool(m.rawToken, "create_task", {
        slug: "repo-less-task",
        title: "Answer the question",
        content: "Provide guidance",
        workflow: "W",
      });
      expect(isErrorResponse(regular)).toBe(false);
      const regularRow = await db
        .select()
        .from(tasks)
        .where(eq(tasks.slug, "repo-less-task"))
        .limit(1);
      expect(regularRow[0]?.kind).toBe("regular");
      expect(regularRow[0]?.deliveryCode).toBe("not_required");

      const goal = await callTool(m.rawToken, "create_task", {
        slug: "repo-less-goal",
        title: "Goal",
        content: "Ship it",
        workflow: "GW",
      });
      expect(isErrorResponse(goal)).toBe(true);
      expect(parseToolPayloadText(goal)).toBe(
        "error: Task repository or base branch is unavailable",
      );
      expect(await db.select().from(tasks).where(eq(tasks.slug, "repo-less-goal"))).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("derives kind from the workflow; supports read/update/list of a created goal; hides the manager task from list_tasks; rejects removed schedule input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);

      /* ——— kind is derived from the workflow, never taken as input ——— */
      await insertGoalWorkflow(db, m.projectId);

      // variant: derives kind='goal' from a goal workflow and kind='regular' otherwise
      const goalBody = await callTool(m.rawToken, "create_task", {
        slug: "the-goal",
        title: "Ship the thing",
        content: "The outcome we want",
        workflow: "GW",
      });
      expect(isErrorResponse(goalBody)).toBe(false);
      const regularBody = await callTool(m.rawToken, "create_task", {
        slug: "the-task",
        title: "Fix the bug",
        content: "A unit of work",
        workflow: "W",
      });
      expect(isErrorResponse(regularBody)).toBe(false);
      const goalRow = await db.select().from(tasks).where(eq(tasks.slug, "the-goal")).limit(1);
      expect(goalRow[0]?.kind).toBe("goal");
      expect(goalRow[0]?.deliveryCode).toBe("required");
      const regularRow = await db.select().from(tasks).where(eq(tasks.slug, "the-task")).limit(1);
      expect(regularRow[0]?.kind).toBe("regular");
      expect(regularRow[0]?.deliveryCode).toBe("required");

      // variant: can read, list and refine the goal it created
      // A create-only capability would be useless — the manager must be able to
      // fix its own typo on a backlog goal.
      const created2 = await callTool(m.rawToken, "create_task", {
        slug: "the-goal-2",
        title: "Ship teh thing",
        content: "The outcome we want",
        workflow: "GW",
      });
      expect(isErrorResponse(created2)).toBe(false);
      const goal2Rows = await db.select().from(tasks).where(eq(tasks.slug, "the-goal-2")).limit(1);
      const goal2Wire = formatTaskRef(m.projectSlug, must(goal2Rows[0], "goal row").number);

      const got = await callTool(m.rawToken, "read", { ref: goal2Wire });
      expect(parseToolPayloadText(got)).toContain("Ship teh thing");

      const updated2 = await callTool(m.rawToken, "update_task", {
        task_id: goal2Wire,
        title: "Ship the thing",
      });
      expect(isErrorResponse(updated2)).toBe(false);

      const listed = await callTool(m.rawToken, "list_tasks", {});
      const parsedList = readTaskText(parseToolPayloadText(listed)) as {
        tasks: { id: string; title: string; kind?: string }[];
      };
      const row2 = parsedList.tasks.find((t) => t.id === goal2Wire);
      expect(row2?.title).toBe("Ship the thing");
      // Stamped so the manager can tell a goal from a task in the listing.
      expect(row2?.kind).toBe("goal");

      // variant: still hides the manager task itself from list_tasks
      const listed2 = await callTool(m.rawToken, "list_tasks", {});
      const parsedList2 = readTaskText(parseToolPayloadText(listed2)) as {
        tasks: { id: string }[];
      };
      const managerRows = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, m.managerTaskId))
        .limit(1);
      const managerWire = formatTaskRef(m.projectSlug, must(managerRows[0], "manager row").number);
      expect(parsedList2.tasks.map((t) => t.id)).not.toContain(managerWire);

      // variant: rejects a schedule on a goal workflow and writes no task row
      const scheduledGoal = await callTool(m.rawToken, "create_task", {
        slug: "scheduled-goal",
        title: "Ship the thing",
        content: "The outcome we want",
        workflow: "GW",
        schedule: {},
      });
      expect(isErrorResponse(scheduledGoal)).toBe(true);
      expect(parseToolPayloadText(scheduledGoal)).toMatch(/schedule|unrecognized/i);
      const noRows = await db.select().from(tasks).where(eq(tasks.slug, "scheduled-goal"));
      expect(noRows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager document MCP tools", () => {
  it("creates, finds, reads, and exact-version updates Library documents", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const m = await scaffoldManagerWithPat(db);
      await insertRegularTask(db, {
        projectId: m.projectId,
        userId: m.userId,
        number: 300,
        workflowId:
          (
            await db
              .select({ workflowId: tasks.workflowId })
              .from(tasks)
              .where(eq(tasks.id, m.managerTaskId))
              .limit(1)
          )[0]?.workflowId ?? undefined,
      });
      const taskRef = formatTaskRef(m.projectSlug, 300);
      const rejectedPlacement = await callTool(m.rawToken, "create_document", {
        placement: "task",
        task_id: taskRef,
        title: "Task brief",
        body: "This must not bypass the manager Library contract.",
        rationale: "Try to override manager placement.",
      });
      expect(isErrorResponse(rejectedPlacement)).toBe(true);
      expect(parseToolPayloadText(rejectedPlacement)).toMatch(/unrecognized keys/i);

      const firstCreated = documentWrite(
        parseToolPayloadText(
          await callTool(m.rawToken, "create_document", {
            title: "Task brief",
            body: "needlefinder task body",
            rationale: "Create the task brief.",
          }),
        ),
      );
      const libraryCreated = documentWrite(
        parseToolPayloadText(
          await callTool(m.rawToken, "create_document", {
            title: "Shared brief",
            body: "Library body",
            rationale: "Create the shared brief.",
          }),
        ),
      );
      const firstCreatedRef = parseUncRef(firstCreated.result_ref);
      const libraryCreatedRef = parseUncRef(libraryCreated.result_ref);
      if (
        firstCreatedRef?.kind !== "documentRevision" ||
        libraryCreatedRef?.kind !== "documentRevision"
      ) {
        throw new Error("manager create_document did not return exact revision refs");
      }

      const [managerAgent] = await db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, m.agentId))
        .limit(1);
      if (!managerAgent) throw new Error("manager agent fixture is incomplete");
      const managerRuntime = await createTestRuntime(db, {
        accountId: m.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: managerRuntime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, managerAgent.id));

      const read = parseToolPayloadText(
        await callTool(m.rawToken, "read", { ref: firstCreated.result_ref }),
      );
      expect(readPresentationFields(read)).toEqual({
        ref: firstCreated.result_ref,
        title: "Task brief",
        kind: "general",
        source: { placement: "library", task_ref: null, backing: "native" },
        body: "needlefinder task body",
      });

      const projectList = parseToolPayloadText(await callTool(m.rawToken, "list_documents"));
      expect(projectList).toContain(`${firstCreated.result_ref}\tTask brief\t[general]`);
      expect(projectList).toContain(`${libraryCreated.result_ref}\tShared brief\t[general]`);
      expect(projectList).not.toContain("source_task");

      const updated = documentWrite(
        parseToolPayloadText(
          await callTool(m.rawToken, "update_document", {
            ref: libraryCreated.result_ref,
            body: "Updated Library body",
            rationale: "Record the shared decision.",
          }),
        ),
      );
      const stale = await callTool(m.rawToken, "update_document", {
        ref: libraryCreated.result_ref,
        body: "Stale overwrite",
        rationale: "Attempt a stale update.",
      });
      expect(updated.result_ref).not.toBe(libraryCreated.result_ref);
      expect(isErrorResponse(stale)).toBe(true);
      expect(parseToolPayloadText(stale)).toMatch(/conflict/i);

      for (let i = 0; i < 50; i++) {
        await callTool(m.rawToken, "create_document", {
          title: `Filler ${String(i)}`,
          body: "Unrelated document.",
          rationale: "Create a discovery fixture.",
        });
      }
      const found = parseToolPayloadText(
        await callTool(m.rawToken, "list_documents", { query: "needlefinder" }),
      );
      expect(found).toBe(`${firstCreated.result_ref}\tTask brief\t[general]\tread-only: read_only`);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("registers manager document writes for a runtime-authenticated manager", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.MCP_SESSION_JWT_SECRET = "test-secret-that-is-long-enough";
      const m = await scaffoldManagerWithPat(db);
      const [agent] = await db.select().from(agents).where(eq(agents.id, m.agentId)).limit(1);
      const [managerTask] = await db
        .select()
        .from(tasks)
        .where(eq(tasks.id, m.managerTaskId))
        .limit(1);
      if (!agent || !managerTask) throw new Error("manager fixture is incomplete");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: m.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, agent.id));
      await db
        .update(projects)
        .set({ managerRoleId: agent.roleId })
        .where(eq(projects.id, m.projectId));
      const token = await signMcpJwt(
        {
          sub: agent.wireName,
          task: formatTaskSessionClaimForTest(managerTask.number),
          projectId: m.projectId,
          role: "manager",
          executionGeneration: agent.executionGeneration,
        },
        getMcpJwtSecret(),
      );
      const created = await callTool(token, "create_document", {
        title: "Runtime manager document",
        body: "Created through the runtime session.",
        rationale: "Exercise manager runtime authority.",
      });
      expect(isErrorResponse(created), parseToolPayloadText(created)).toBe(false);
      const payload = documentWrite(parseToolPayloadText(created));
      expect(payload.result_ref).toEqual(expect.any(String));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("manager ask_user", () => {
  async function listToolNames(token: string): Promise<Set<string>> {
    const res = await handleMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "mcp-protocol-version": "2024-11-05",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    const body = (await res.json()) as { result?: { tools: { name: string }[] } };
    return new Set((body.result?.tools ?? []).map((tool) => tool.name));
  }

  it("asks the user through a question todo from the runtime manager only", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.MCP_SESSION_JWT_SECRET = "test-secret-that-is-long-enough";
      const m = await scaffoldManagerWithPat(db);
      // A client-MCP manager talks to its user in its own client.
      expect((await listToolNames(m.rawToken)).has("ask_user")).toBe(false);

      const agent = must(
        (await db.select().from(agents).where(eq(agents.id, m.agentId)).limit(1))[0],
        "manager agent",
      );
      const managerTask = must(
        (await db.select().from(tasks).where(eq(tasks.id, m.managerTaskId)).limit(1))[0],
        "manager task",
      );
      const { runtimeId } = await createTestRuntime(db, {
        accountId: m.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, agent.id));
      await db
        .update(projects)
        .set({ managerRoleId: agent.roleId })
        .where(eq(projects.id, m.projectId));
      const token = await signMcpJwt(
        {
          sub: agent.wireName,
          task: formatTaskSessionClaimForTest(managerTask.number),
          projectId: m.projectId,
          role: "manager",
          executionGeneration: agent.executionGeneration,
        },
        getMcpJwtSecret(),
      );
      expect((await listToolNames(token)).has("ask_user")).toBe(true);

      const asked = await callTool(token, "ask_user", {
        user: "user_testuser",
        questions: [{ content: "Create task A?", choices: ["Yes", "No"] }],
      });
      expect(isErrorResponse(asked)).toBe(false);
      const [question] = await db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, m.managerTaskId), eq(todos.kind, "question")));
      expect(question).toMatchObject({
        targetType: "user",
        targetUserId: m.userId,
        createdByAgentId: agent.id,
        completed: false,
      });
      expect((await resolveTaskState(db, m.managerTaskId))?.pendingUserQuestionIds).toEqual([
        must(question, "question").id,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
