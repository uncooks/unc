import { storeTestBlob } from "../helpers/upload-storage";
import type { JsonValue } from "@/lib/json-value";
import type { ToolPresentation } from "@/server/mcp/render/types";
import { readCoordinationText, readTodoText } from "../helpers/mcp-text";
import { renderGeneric, row } from "@/server/mcp/render/generic";
import { mergeToolRenderers, renderToolResult } from "@/server/mcp/render";
import { errText } from "@/server/mcp/register-tools";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { materializationOf, renderMaterialization } from "../helpers/runtime-materialization";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
/* eslint-disable @typescript-eslint/no-restricted-types -- tests parse loose JSON-RPC shapes */
import { ensureTaskPlanCycleClaimTx } from "@/server/engine/plan-serial";
import { describe, expect, it, beforeEach, vi } from "vitest";
import { count, eq } from "drizzle-orm";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { ulid } from "ulid";
import {
  agents,
  events,
  memories,
  memoryKinds,
  memoryStages,
  plans,
  projects,
  tasks,
  todos,
  uploads,
} from "@/server/db/schema";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { resolveTaskState } from "@/server/task-state/resolve";
import { formatPlanRevisionRefById } from "@/server/engine/plan-refs";
import { mcpNullableInput } from "@/server/mcp/input-schemas";
import * as z from "zod";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { isRuntimeConnected } from "@/server/runtime/connection";
import { createTestRuntime } from "../helpers/runtime-fixtures";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => false),
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

beforeEach(() => {
  process.env.VITEST = "true";
  vi.clearAllMocks();
  vi.mocked(isRuntimeConnected).mockReturnValue(false);
});

interface McpTextContent {
  type: string;
  text: string;
}

interface McpToolResponse {
  result?: { content: McpTextContent[]; isError?: boolean };
  error?: { message: string };
}

type ToolArgs = Record<
  string,
  string | number | boolean | null | undefined | Record<string, unknown>
>;

async function callTool(
  token: string,
  toolName: string,
  args: ToolArgs = {},
  // Memory CRUD tools are only registered for coordinator/worker when the
  // request comes via the `mem` CLI proxy (tagged `x-unc-client: mem`).
  // `asMem` simulates that client so memory write tools resolve.
  asMem = false,
  requestId: string | number = 1,
): Promise<McpToolResponse> {
  const res = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(asMem
          ? { "x-unc-client": "mem" }
          : ["assign", "create_todo", "get_todo", "list_todos"].includes(toolName)
            ? { "x-unc-client": "todos" }
            : {}),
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

function getText(body: McpToolResponse): string {
  return body.result?.content[0]?.text ?? "";
}

function savedMemory(body: McpToolResponse): { id: number; version: string } {
  const text = getText(body);
  const match = /^version: (s[0-9A-Za-z]+\.\d+)\n\n/.exec(text);
  const version = must(match?.[1], "staged memory version");
  const saved = JSON.parse(text.slice(must(match?.[0], "version header").length)) as { id: number };
  expect(typeof saved.id).toBe("number");
  return { id: saved.id, version };
}

async function planSubmissionArgs(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  taskId: string,
  path: string,
): Promise<ToolArgs> {
  const state = await resolveTaskState(db, taskId);
  if (!state) throw new Error("task state missing");
  const [task] = await db
    .select({ projectId: tasks.projectId, projectSlug: projects.slug })
    .from(tasks)
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
    .limit(1);
  if (!task) throw new Error("plan task missing");
  return {
    path,
    current_plan:
      state.currentPlanId === null
        ? null
        : await formatPlanRevisionRefById(db, {
            projectId: task.projectId,
            projectSlug: task.projectSlug,
            taskId,
            planId: state.currentPlanId,
          }),
  };
}

// A runtime agent's first save_memory hits the one-time reflection gate; retry
// once so these round-trip tests observe the actual save regardless of whether
// this call happens to be the agent's first in-process.
async function saveMemory(token: string, args: ToolArgs): Promise<McpToolResponse> {
  const first = await callTool(token, "save_memory", args, true);
  return getText(first).includes("reflection") ? callTool(token, "save_memory", args, true) : first;
}

describe("submit_plan slim wire shape", () => {
  it("normalizes OpenCode's stringified null on the first submission", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 109,
        taskSlug: "task-109",
        taskStatus: "planning",
        coordinatorState: "working",
        requirePlanApproval: true,
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(109),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const legacy = await callTool(
        token,
        "submit_plan",
        { path: "# Legacy input", current_plan_id: "null" },
        false,
        99,
      );
      expect(legacy.error?.message ?? getText(legacy)).toMatch(/current_plan/i);

      const body = await callTool(token, "submit_plan", {
        path: "# Plan from OpenCode",
        current_plan: "null",
      });

      expect(readCoordinationText(getText(body))).toEqual({
        id: `unc://${s.projectSlug}/plan/1-1`,
      });
      const [created] = await db.select().from(plans).where(eq(plans.taskId, s.taskId));
      expect(created?.content).toBe("# Plan from OpenCode");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays the same MCP request identity and conflicts on changed content", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 110,
        taskSlug: "task-110",
        taskStatus: "planning",
        coordinatorState: "working",
        requirePlanApproval: true,
      });
      const submission = await planSubmissionArgs(db, s.taskId, "# Stable plan");
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(110),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const first = await callTool(token, "submit_plan", submission, false, 42);
      const replay = await callTool(token, "submit_plan", submission, false, 42);
      expect(readCoordinationText(getText(first))).toEqual({
        id: `unc://${s.projectSlug}/plan/1-1`,
      });
      expect(readCoordinationText(getText(replay))).toEqual(readCoordinationText(getText(first)));
      const [rowCount] = await db
        .select({ value: count() })
        .from(plans)
        .where(eq(plans.taskId, s.taskId));
      expect(rowCount?.value).toBe(1);

      const mismatch = await callTool(
        token,
        "submit_plan",
        { ...submission, path: "# Different plan" },
        false,
        42,
      );
      expect(getText(mismatch)).toMatch(/reused with different content/i);
      const [afterMismatch] = await db
        .select({ value: count() })
        .from(plans)
        .where(eq(plans.taskId, s.taskId));
      expect(afterMismatch?.value).toBe(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns the plan revision ref and exposes it through both plan reads", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 100,
        taskSlug: "task-100",
        taskStatus: "planning",
        coordinatorState: "working",
        requirePlanApproval: true,
      });
      const submission = await planSubmissionArgs(db, s.taskId, "# Plan body");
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
      const body = await callTool(token, "submit_plan", submission);
      const text = getText(body);
      const parsed = readCoordinationText(text) as Record<string, unknown>;
      const firstRef = `unc://${s.projectSlug}/plan/1-1`;
      expect(parsed).toEqual({ id: firstRef });

      const resubmitted = await callTool(
        token,
        "submit_plan",
        { path: "# Revised plan body", current_plan: firstRef },
        false,
        2,
      );
      const secondRef = `unc://${s.projectSlug}/plan/1-2`;
      expect(readCoordinationText(getText(resubmitted))).toEqual({ id: secondRef });
      const stale = await callTool(
        token,
        "submit_plan",
        { path: "# Stale replacement", current_plan: firstRef },
        false,
        3,
      );
      expect(getText(stale)).toMatch(/not the current revision/i);

      const otherTaskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: otherTaskId,
          projectId: s.projectId,
          number: 101,
          workflowId: s.workflowId,
          slug: "task-101-other",
          title: "Other task",
          content: "Other task",
          requirePlanApproval: true,
          createdBy: s.userId,
          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: "test-create-other-plan-task",
        ingress: "browser",
        receipt: { scope: "project", scopeId: s.projectId },
      });
      await ensureTaskPlanCycleClaimTx(db, otherTaskId, 1);
      const otherPlanId = ulid();
      await db.insert(plans).values({
        id: otherPlanId,
        taskId: otherTaskId,
        content: "# Other plan",
        approvalStatus: "pending",
        revision: 1,
        cycle: 1,
        isCurrent: true,
      });
      const otherRef = await formatPlanRevisionRefById(db, {
        projectId: s.projectId,
        projectSlug: s.projectSlug,
        taskId: otherTaskId,
        planId: otherPlanId,
      });
      const crossTask = await callTool(
        token,
        "submit_plan",
        { path: "# Cross-task replacement", current_plan: otherRef },
        false,
        4,
      );
      expect(getText(crossTask)).toMatch(/names another task/i);

      const rows = await db
        .select({ revision: plans.revision })
        .from(plans)
        .where(eq(plans.taskId, s.taskId));
      expect(rows.map((row) => row.revision).sort()).toEqual([1, 2]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("auto-approves when requirePlanApproval=false", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 109,
        taskSlug: "task-109",
        requirePlanApproval: false,
        taskStatus: "planning",
        coordinatorState: "working",
      });
      const submission = await planSubmissionArgs(db, s.taskId, "# Plan");
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(109),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "submit_plan", submission);
      const parsed = readCoordinationText(getText(body)) as Record<string, unknown>;
      expect(parsed).toEqual({ id: `unc://${s.projectSlug}/plan/1-1` });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("nullable MCP input normalization", () => {
  it("normalizes stringified null for scalar and object schemas", () => {
    const scalar = mcpNullableInput(z.string().min(1));
    const object = mcpNullableInput(z.object({ owner_id: z.string().min(1) }));

    expect(scalar.parse("null")).toBeNull();
    expect(scalar.parse("plan_123")).toBe("plan_123");
    expect(object.parse("null")).toBeNull();
    expect(object.parse({ owner_id: "review_123" })).toEqual({ owner_id: "review_123" });
    expect(() => object.parse({ owner_id: "" })).toThrow();
  });
});

describe("get_memory header lines", () => {
  it("reports remaining budget against the cap, and hides the version from a non-mem caller", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 106,
        taskSlug: "task-106",
        coordinatorState: "working",
      });
      await db.insert(memoryKinds).values({
        id: crypto.randomUUID(),
        projectId: s.projectId,
        name: "entity",
        description: "Entity-type memories for tests.",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(106),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      const content = "Body of a capped memory.";
      const saveBody = await saveMemory(token, {
        description: "cap header subject",
        kind: "entity",
        content,
      });
      const { id: seq, version } = savedMemory(saveBody);
      // Plain text hides the seq from the transcript; the event carries it as a ref.
      const saveEvents = await db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.taskId, s.taskId));
      expect(
        saveEvents
          .map(({ payload }) => payload)
          .filter((payload) => payload.type === "McpToolCall" && payload.tool === "save_memory")
          .at(-1),
      ).toMatchObject({ entityRef: { kind: "memory", memoryId: seq } });

      // `chars:` is what replaces the `mem get … | wc -c` agents were doing.
      const text = getText(await callTool(token, "get_memory", { id: seq }, true));
      expect(text).toContain(`version: ${version}`);
      expect(text).toContain(`chars: ${String(content.length)}/4096`);
      // The body still starts after the first blank line, untouched.
      expect(text.split("\n\n").slice(1).join("\n\n")).toBe(content);

      // Only the `mem` client is told the version; a direct caller is not.
      expect(getText(await callTool(token, "get_memory", { id: seq }, false))).not.toContain(
        "version:",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("omits the cap line for the uncapped unc kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 107,
        taskSlug: "task-107",
        coordinatorState: "working",
      });
      const [kind] = await db
        .insert(memoryKinds)
        .values({
          id: crypto.randomUUID(),
          projectId: s.projectId,
          name: "unc",
          description: "System guidance memories.",
        })
        .returning();
      const memoryId = crypto.randomUUID();
      await db.insert(memories).values({
        id: memoryId,
        projectId: s.projectId,
        seq: 1,
        description: "unc guidance",
        kindId: must(kind, "unc kind").id,
        content: "Guidance with no size limit.",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(107),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      // Quoting a limit here would be a lie: `unc` is not capped.
      const text = getText(await callTool(token, "get_memory", { id: 1 }, true));
      expect(text).toContain("unc guidance");
      expect(text).not.toContain("chars:");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("memory_changelog plain-text round-trip", () => {
  it("round-trips multi-line markdown content through update_memory without escaping newlines", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 103,
        taskSlug: "task-103",
        coordinatorState: "working",
      });

      // Seed an "entity" kind so save_memory can resolve a kind.
      await db.insert(memoryKinds).values({
        id: crypto.randomUUID(),
        projectId: s.projectId,
        name: "entity",
        description: "Entity-type memories for tests.",
      });

      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(103),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );

      // Multi-line markdown content with a literal `---` horizontal rule —
      // the entry separator must NOT be `---` so that a content body
      // containing one cannot collide with the boundary.
      const initialContent = "Line 1\nLine 2\n---\n## Section\n\n- bullet";
      const updatedContent = "First line\n\nSecond line with **bold**\n\n---\n\nFinal line";

      // save_memory
      const saveBody = await saveMemory(token, {
        description: "round-trip subject",
        kind: "entity",
        content: initialContent,
      });
      const { id: seq, version } = savedMemory(saveBody);
      expect(typeof seq).toBe("number");

      // update_memory — produces a "memory-updated" changelog entry with the
      // full new_content body in the diff.
      await callTool(
        token,
        "update_memory",
        {
          id: seq,
          content: updatedContent,
          rationale: "test update",
          version,
        },
        true,
      );

      // memory_changelog
      const changelogBody = await callTool(token, "memory_changelog", { memoryId: seq });
      const changelogText = getText(changelogBody);

      // Plain text — real newlines, no escape sequences.
      expect(changelogText).toContain("\n");
      expect(changelogText).not.toMatch(/\\n/);

      // Each entry includes its publication status and no
      // created_at field.
      expect(changelogText).toMatch(/^memory_id: /m);
      expect(changelogText).toMatch(/^action: /m);
      expect(changelogText.match(/^status: pending$/gm)).toHaveLength(2);
      expect(changelogText).toMatch(/^rationale: /m);
      expect(changelogText).toMatch(/^diff:$/m);
      expect(changelogText).not.toMatch(/^created_at:/m);

      // Both the original and updated content blocks appear verbatim.
      expect(changelogText).toContain(initialContent);
      expect(changelogText).toContain(updatedContent);

      // Entries are joined with the non-markdown delimiter.
      expect(changelogText).toContain("\n========\n");

      // Round-trip: extract the latest new_content body and feed it back
      // into update_memory, then verify the DB content matches the original
      // updated_content character-for-character.
      const headIdx = changelogText.indexOf("new_content:\n");
      expect(headIdx).toBeGreaterThanOrEqual(0);
      const bodyStart = headIdx + "new_content:\n".length;
      const tailIdx = changelogText.indexOf("\n========\n", bodyStart);
      const extracted =
        tailIdx === -1 ? changelogText.slice(bodyStart) : changelogText.slice(bodyStart, tailIdx);

      expect(extracted).toBe(updatedContent);

      // Push the extracted content back through update_memory and verify the
      // persisted DB row matches.
      await callTool(
        token,
        "update_memory",
        {
          id: seq,
          content: extracted,
          rationale: "round-trip echo",
        },
        true,
      );
      const row = await db
        .select({ content: memoryStages.content })
        .from(memoryStages)
        .where(eq(memoryStages.seq, seq))
        .limit(1);
      expect(row[0]?.content).toBe(updatedContent);
      expect(await db.select().from(memories)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("renders description changes with the arrow format and separates entries with ========", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 110,
        taskSlug: "task-110",
        coordinatorState: "working",
      });
      await db.insert(memoryKinds).values({
        id: crypto.randomUUID(),
        projectId: s.projectId,
        name: "entity",
        description: "Entity-type memories for tests.",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(110),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const create = await saveMemory(token, {
        description: "first description",
        kind: "entity",
        content: "body",
      });
      const { id: seq, version } = savedMemory(create);
      await callTool(
        token,
        "update_memory",
        {
          id: seq,
          description: "second description",
          rationale: "rename",
          version,
        },
        true,
      );

      const body = await callTool(token, "memory_changelog", { memoryId: seq });
      const text = getText(body);
      // Two entries (create + update) joined by `========`.
      const segments = text.split("\n========\n");
      expect(segments.length).toBe(2);
      // The arrow format appears for the description change.
      expect(text).toContain("description: first description → second description");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("list_todos slim shape", () => {
  it("coordinator view drops content and resolution; keeps id, agent_id, kind, completed, parent_id, commit_sha", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 104,
        taskSlug: "task-104",
        coordinatorState: "working",
      });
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
      await callTool(token, "create_todo", { content: "track progress" });

      const body = await callTool(token, "list_todos");
      const text = getText(body);
      const parsed = readTodoText(text) as { todos: Record<string, unknown>[] };
      expect(parsed.todos.length).toBeGreaterThan(0);
      const row = parsed.todos[0];
      if (!row) throw new Error("expected at least one todo");
      expect(row).not.toHaveProperty("content");
      expect(row).not.toHaveProperty("resolution");
      expect(row).toHaveProperty("id");
      expect(row).toHaveProperty("agent_id");
      expect(row).toHaveProperty("kind");
      expect(row).toHaveProperty("completed");
      expect(row).not.toHaveProperty("parent_id");
      expect(row).not.toHaveProperty("commit_sha");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("worker view drops content/resolution/agent_id; keeps id, kind, completed only", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 105,
        taskSlug: "task-105",
        coordinatorState: "working",
        workerState: "working",
      });
      const workerWire = s.worker?.wireName ?? "worker";
      // Coordinator assigns the worker a todo so the worker's own list is non-empty.
      const coordToken = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(105),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const assignment = await callTool(coordToken, "assign", {
        agent_id: workerWire,
        content: "do the thing",
      });
      expect(assignment.result?.isError, getText(assignment)).toBeUndefined();

      const workerToken = await signMcpJwt(
        {
          sub: workerWire,
          task: formatTaskSessionClaimForTest(105),
          projectId: s.projectId,
          role: "worker",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(workerToken, "list_todos");
      // No agent_id → split shape: the worker's own todos (`yours`) carry only
      // id/kind/completed — no content/resolution/agent_id.
      const parsed = readTodoText(getText(body)) as {
        yours: Record<string, unknown>[];
        others: Record<string, unknown>[];
      };
      expect(parsed.yours.length).toBeGreaterThan(0);
      const row = parsed.yours[0];
      if (!row) throw new Error("expected at least one todo");
      expect(Object.keys(row).sort()).toEqual(["completed", "id", "kind"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("get_todo plain-text", () => {
  it("coordinator view includes id, kind, completed, agent_id and full content body", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 106,
        taskSlug: "task-106",
        coordinatorState: "working",
      });
      const readerRuntime = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: readerRuntime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.taskId, s.taskId));
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(106),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const todoContent = "Step A\nStep B\n\n- detail";
      const create = await callTool(token, "create_todo", { content: todoContent });
      const seq = (readCoordinationText(getText(create)) as { id: number }).id;

      const got = await callTool(token, "get_todo", { id: seq });
      const text = getText(got);
      expect(text).toMatch(/^id: /m);
      expect(text).toMatch(/^kind: /m);
      expect(text).toMatch(/^completed: /m);
      expect(text).toMatch(/^agent_id: /m);
      expect(text).toContain(todoContent);
      // No \n escape sequences should appear in the rendered body.
      expect(text).not.toMatch(/\\n/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("summary_only returns id + completed + resolution only, dropping content and kind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 109,
        taskSlug: "task-109",
        coordinatorState: "working",
      });
      const readerRuntime = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: readerRuntime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.taskId, s.taskId));
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(109),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const todoContent = "the original body I already have";
      const create = await callTool(token, "create_todo", { content: todoContent });
      const seq = (readCoordinationText(getText(create)) as { id: number }).id;

      const got = await callTool(token, "get_todo", { id: seq, summary_only: true });
      const text = getText(got);
      expect(text).toMatch(/^id: /m);
      expect(text).toMatch(/^completed: /m);
      // Body and kind are dropped in the cheap-poll variant.
      expect(text).not.toContain(todoContent);
      expect(text).not.toMatch(/^kind: /m);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("summary_only reads a short assignment resolution without runtime commands", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 112,
        taskSlug: "task-112",
        coordinatorState: "working",
      });
      const readerRuntime = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: readerRuntime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.taskId, s.taskId));
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(112),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        kind: "assignment",
        targetType: "agent",
        targetAgentId: s.coordinator.id,
        content: "Assignment body that must stay untouched.",
        completed: true,
        completedAt: new Date(),
        resolution: "Finished successfully.",
      });

      const got = await callTool(token, "get_todo", { id: 1, summary_only: true });
      expect(got.error).toBeUndefined();
      expect(getText(got)).toBe("id: 1\ncompleted: true\n\nresolution:\nFinished successfully.");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("summary_only describes only a long resolution with the captured runtime identity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtime = await createTestRuntime(db, {
        accountId: "get-todo-summary-test",
      });
      const s = await scaffoldTask(db, {
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: runtime.runtimeId },
        taskNumber: 113,
        taskSlug: "task-113",
        coordinatorState: "working",
      });
      const incarnationId = "00000000-0000-4000-8000-000000000113";
      await db
        .update(agents)
        .set({ turnIncarnationId: incarnationId })
        .where(eq(agents.id, s.coordinator.id));
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(113),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const resolution = "r".repeat(500);
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        kind: "assignment",
        targetType: "agent",
        targetAgentId: s.coordinator.id,
        content: "Assignment body that must not be filed by a summary poll.",
        completed: true,
        completedAt: new Date(),
        resolution,
      });

      const got = await callTool(token, "get_todo", { id: 1, summary_only: true });
      expect(got.error).toBeUndefined();
      const descriptor = materializationOf(got.result ?? {});
      expect(descriptor.execution).toEqual({
        agentId: s.coordinator.id,
        executionGeneration: 0,
        spawnIncarnationId: incarnationId,
      });
      expect(descriptor.files).toHaveLength(1);
      expect(descriptor.files[0]?.relativePath).toBe(`${s.projectSlug}/todo/113/1.resolution.md`);
      expect(renderMaterialization(descriptor).files[0]?.content).toBe(resolution);
      expect(getText(got)).toContain(resolution);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("summary_only resolves uploads from an inline resolution while ignoring content uploads", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtime = await createTestRuntime(db, {
        accountId: "get-todo-summary-upload-test",
      });
      const s = await scaffoldTask(db, {
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: runtime.runtimeId },
        taskNumber: 114,
        taskSlug: "task-114",
        coordinatorState: "working",
      });
      const incarnationId = "00000000-0000-4000-8000-000000000114";
      await db
        .update(agents)
        .set({ turnIncarnationId: incarnationId })
        .where(eq(agents.id, s.coordinator.id));
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(114),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const resolutionUploadId = crypto.randomUUID();
      const contentUploadId = crypto.randomUUID();
      await db.insert(uploads).values([
        {
          id: resolutionUploadId,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: "result.txt",
          blobId: await storeTestBlob(db),
          sizeBytes: 6,
          mimeType: "text/plain",
        },
        {
          id: contentUploadId,
          projectId: s.projectId,
          taskId: s.taskId,
          uploadedBy: s.userId,
          filename: "content.txt",
          blobId: await storeTestBlob(db),
          sizeBytes: 7,
          mimeType: "text/plain",
        },
      ]);
      await db.insert(todos).values([
        {
          id: ulid(),
          taskId: s.taskId,
          seq: 1,
          kind: "assignment",
          targetType: "agent",
          targetAgentId: s.coordinator.id,
          content: "Assignment body without uploads.",
          completed: true,
          completedAt: new Date(),
          resolution: `See [the result](upload://${resolutionUploadId}).`,
        },
        {
          id: ulid(),
          taskId: s.taskId,
          seq: 2,
          kind: "assignment",
          targetType: "agent",
          targetAgentId: s.coordinator.id,
          content: `Read [the input](upload://${contentUploadId}).`,
          completed: true,
          completedAt: new Date(),
          resolution: "Done without an attachment.",
        },
      ]);

      const got = await callTool(token, "get_todo", { id: 1, summary_only: true });
      expect(got.error).toBeUndefined();
      const descriptor = materializationOf(got.result ?? {});
      const text = renderMaterialization(descriptor).text;
      expect(getText(got)).toContain(`upload://${resolutionUploadId}`);
      expect(text).toContain(
        `resolution:\nSee [the result](file:///repos/agents/${String(s.coordinator.id)}/${s.projectSlug}/upload/114/${resolutionUploadId}/result.txt).`,
      );
      expect(text).not.toContain("upload://");

      const contentOnly = await callTool(token, "get_todo", { id: 2, summary_only: true });
      expect(contentOnly.error).toBeUndefined();
      expect(getText(contentOnly)).toContain("resolution:\nDone without an attachment.");

      expect(descriptor.uploads.map((upload) => upload.uploadId)).toEqual([resolutionUploadId]);
      expect(materializationOf(contentOnly.result ?? {}).uploads).toEqual([]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns a todo whose upload ref resolves nowhere, keeping the ref as text with a note", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const runtime = await createTestRuntime(db, {
        accountId: "get-todo-missing-upload-test",
      });
      const s = await scaffoldTask(db, {
        withWorker: false,
        withRuntime: { coordinatorRuntimeId: runtime.runtimeId },
        taskNumber: 115,
        taskSlug: "task-115",
        coordinatorState: "working",
      });
      await db
        .update(agents)
        .set({ turnIncarnationId: "00000000-0000-4000-8000-000000000115" })
        .where(eq(agents.id, s.coordinator.id));
      vi.mocked(isRuntimeConnected).mockReturnValue(true);
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(115),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const missingId = crypto.randomUUID();
      await db.insert(todos).values({
        id: ulid(),
        taskId: s.taskId,
        seq: 1,
        kind: "assignment",
        targetType: "agent",
        targetAgentId: s.coordinator.id,
        content: "Short assignment.",
        completed: true,
        completedAt: new Date(),
        resolution: `See [the log](upload://${missingId}).`,
      });

      for (const args of [{ id: 1 }, { id: 1, summary_only: true }]) {
        const got = await callTool(token, "get_todo", args);
        expect(got.error).toBeUndefined();
        const text = renderMaterialization(materializationOf(got.result ?? {})).text;
        expect(text).toContain(`resolution:\nSee [the log](upload://${missingId}).`);
        expect(text).toContain(`[attachment unavailable: ${missingId}]`);
      }
      const commands = vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command);
      expect(commands.filter((command) => command.type === "AttachUploads")).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("worker view excludes agent_id but includes content body", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 107,
        taskSlug: "task-107",
        coordinatorState: "working",
        workerState: "working",
      });
      const readerRuntime = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId: readerRuntime.runtimeId, turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.taskId, s.taskId));
      const workerWire = s.worker?.wireName ?? "worker";
      const workerToken = await signMcpJwt(
        {
          sub: workerWire,
          task: formatTaskSessionClaimForTest(107),
          projectId: s.projectId,
          role: "worker",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const todoContent = "worker self-note\nwith two lines";
      const create = await callTool(workerToken, "create_todo", { content: todoContent });
      const seq = (readCoordinationText(getText(create)) as { id: number }).id;

      const got = await callTool(workerToken, "get_todo", { id: seq });
      const text = renderMaterialization(materializationOf(got.result ?? {})).text;
      expect(text).toMatch(/^id: /m);
      expect(text).toMatch(/^kind: /m);
      expect(text).toMatch(/^completed: /m);
      // No agent_id for worker view.
      expect(text).not.toMatch(/^agent_id:/m);
      expect(text).toContain(todoContent);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns todo not found for an unknown seq", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 108,
        taskSlug: "task-108",
        coordinatorState: "working",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(108),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "get_todo", { id: 9999 });
      const text = getText(body);
      expect(body.result?.isError).toBe(true);
      expect(text).toMatch(/^error: .*todo not found/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("MCP presentation foundation", () => {
  it("renders generic scalar, nested and multiline values without protocol JSON", () => {
    expect(renderGeneric({ ok: true })).toBe("ok");
    expect(
      renderGeneric({
        count: 2,
        enabled: false,
        missing: null,
        labels: ["one", "two"],
        nested: { state: "idle" },
        body: "first\nsecond",
      }),
    ).toBe("count: 2\nenabled: no\nlabels: one, two\nnested.state: idle\nbody:\nfirst\nsecond");
    expect(
      renderGeneric({
        labels: [],
        entries: [
          { id: "a", state: "idle" },
          { id: "b", state: "working" },
        ],
      }),
    ).toBe("labels: none\nentries:\na  idle\nb  working");
    expect(row("agent\tname", "line\none", null, undefined, "idle")).toBe(
      "agent name\tline one\tidle",
    );
  });

  it("refuses duplicate package renderer names", () => {
    expect(() =>
      mergeToolRenderers({ list_agents: renderGeneric }, { list_agents: renderGeneric }),
    ).toThrow("Duplicate MCP tool renderer: list_agents");
  });

  it("keeps machine error bytes while presenting agent error and recovery fields", () => {
    expect(errText("blocked", "machine")).toEqual({
      content: [{ type: "text", text: '{"error":"blocked"}' }],
      isError: true,
    });
    expect(errText("blocked", "text", { retry: "start the worker", available: true })).toEqual({
      content: [{ type: "text", text: "error: blocked\nretry: start the worker\navailable: yes" }],
      isError: true,
    });
  });

  it("presents SDK validation/unknown-tool errors and preserves CLI results", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 190,
        taskStatus: "running",
        coordinatorState: "working",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(190),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const invalid = await callTool(token, "create_todo", {});
      expect(invalid.result?.isError).toBe(true);
      expect(getText(invalid)).toMatch(/^error: invalid arguments for create_todo\ncontent: /);
      expect(getText(invalid)).not.toContain('"code"');
      const unknownTool = await callTool(token, "not_an_unc_tool", {});
      expect(unknownTool.result?.isError).toBe(true);
      expect(getText(unknownTool)).toBe(
        "error: invalid arguments for not_an_unc_tool\ntool: Tool not_an_unc_tool not found",
      );
      const machine = await callTool(
        token,
        "create_todo",
        { content: "CLI keeps its wire format" },
        true,
      );
      expect(getText(machine)).toBe(
        JSON.stringify({
          id: 1,
          warning:
            "Warning: no approved plan yet. Submit your plan with submit_plan and wait for approval before tracking execution todos.",
        }),
      );
      const machineInvalid = await callTool(token, "create_todo", {}, true);
      expect(machineInvalid.result?.isError).toBe(true);
      expect(getText(machineInvalid)).toContain("Input validation error");
      const eventsWritten = await db.select().from(events).where(eq(events.taskId, s.taskId));
      expect(
        eventsWritten.filter(
          (event) =>
            event.eventType === "McpToolCall" &&
            event.payload.type === "McpToolCall" &&
            event.payload.tool === "create_todo",
        ),
      ).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("coordination text formats", () => {
  it("renders the coordination tool shapes with tab-delimited semantic labels", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: true });
      const session = buildMcpSession(s, "coordinator");
      const cases: {
        name: string;
        data: JsonValue;
        expected: string;
        presentation?: ToolPresentation;
      }[] = [
        {
          name: "list_agents",
          data: {
            agents: [
              {
                agent_id: "rust_2",
                state: "stopped",
                context_pct: 12,
                compactions: 1,
                description: "Writes Rust",
              },
              { agent_id: "custom", state: "idle", compactions: 0, description: "" },
            ],
          },
          expected: "rust_2\tstopped\tcontext 12%\t1 compaction\tWrites Rust\ncustom\tidle",
        },
        {
          name: "get_agent",
          data: {
            agent_id: "rust",
            description: "Writes Rust",
            state: "stopped",
            worktree_path: "/tmp/x",
            branch_name: "work",
            context_pct: 0,
            compactions: 0,
          },
          expected:
            "agent: rust\ndescription: Writes Rust\nstate: stopped\nworktree: /tmp/x\nbranch: work\ncontext: 0%\ncompactions: 0",
        },
        {
          name: "add_worker",
          data: {
            workers: [
              { agent_id: "rust", status: "spawned" },
              { agent_id: "rust_2", status: "spawned" },
              { agent_id: "rust_3", status: "failed", error: "not available" },
              { agent_id: "rust_4", status: "waiting", message: "waiting for a free agent slot" },
            ],
          },
          expected:
            "rust\tspawned\nrust_2\tspawned\nrust_3\tfailed: not available\nrust_4\twaiting: waiting for a free agent slot",
        },
        {
          name: "fork_agent",
          data: {
            forks: [
              { agent_id: "ts_2", status: "spawned" },
              { agent_id: "ts_3", status: "waiting", error: "waiting for a free agent slot" },
              {
                agent_id: "ts_4",
                status: "waiting",
                error: "fork needs 2 agent slots on workstation (limit 1)",
              },
              { agent_id: "ts_5", status: "failed", error: "capture failed" },
              { agent_id: "ts_6", status: "waiting" },
            ],
            source_assignment_error: "stopped",
          },
          expected:
            "ts_2\tspawned\nts_3\twaiting: waiting for a free agent slot\nts_4\twaiting: fork needs 2 agent slots on workstation (limit 1)\nts_5\tfailed: capture failed\nts_6\twaiting: waiting for a free agent slot\nsource assignment failed: stopped",
        },
        {
          name: "list_todos",
          data: {
            todos: [
              {
                id: 9,
                kind: "assignment",
                completed: false,
                agent_id: "ts",
                parent_id: 3,
                commit_sha: "abc",
              },
            ],
            has_more: true,
            next_offset: 50,
          },
          expected: "#9\tassignment\topen\t@ts\tparent #3\tcommit abc\nmore: next offset 50",
        },
        { name: "list_todos", data: { yours: [], others: [] }, expected: "none" },
        {
          name: "list_tasks",
          data: {
            tasks: [
              {
                id: "unc://p/task/1",
                status: "created",
                slug: "one",
                title: "Title\npart\ttwo",
                has_brief: true,
                kind: "goal",
              },
            ],
            has_more: true,
            next_offset: 1,
          },
          expected:
            "unc://p/task/1\tcreated\tone\tTitle part two\thas brief\tgoal task\nmore: next offset 1",
        },
        {
          name: "list_workflows",
          data: {
            workflows: [
              {
                name: "secure",
                coordinator_role: "coord",
                worker_roles: ["sec-review"],
                is_goal_workflow: true,
                deleted: true,
              },
            ],
          },
          presentation: {
            workflowRows: [
              {
                description: "Description",
                workerMemberships: [
                  { name: "sec-review", isValidator: true, isDefaultValidator: true },
                ],
              },
            ],
          },
          expected:
            "secure[goal, deleted]: coord (coordinator), sec-review (default validator)\tDescription",
        },
        {
          name: "list_linked_dev_targets",
          data: [
            {
              projectId: "project-docs",
              slug: "docs",
              defaultBranch: "main",
              hasRepo: true,
              current: true,
              workflows: [
                { id: "workflow-ts", name: "ts" },
                { id: "workflow-review", name: "review" },
              ],
            },
            {
              projectId: "project-empty",
              slug: "empty",
              defaultBranch: "master",
              hasRepo: false,
              current: false,
              workflows: [],
            },
          ],
          expected:
            "project-docs\tdocs\tcurrent\trepo\tmain\tworkflows: ts (workflow-ts), review (workflow-review)\n" +
            "project-empty\tempty\tlinked\tno repo\tmaster\tworkflows: none",
        },
        { name: "list_linked_dev_targets", data: [], expected: "none" },
        {
          name: "request_validation",
          data: {
            round_id: 7,
            validations: [
              {
                ref: "unc://p/validation/7",
                role: "sec-review",
                validator: "reviewer_2",
                status: "queued",
              },
            ],
          },
          expected: "round 7\nunc://p/validation/7\tsec-review (reviewer_2)\tqueued",
        },
        {
          name: "stop_agent",
          data: { ok: true, retired: true, stopped: false, warning: "may still run" },
          presentation: { agent: "rust" },
          expected: "retired rust; process stop not accepted\nwarning: may still run",
        },
        {
          name: "set_task_progress",
          data: { ok: true, progress_pct: 60, reached: false },
          expected: "progress: 60%\nnot reached",
        },
        {
          name: "set_task_progress",
          data: { ok: true, progress_pct: 100, reached: true, next: "Call `submit_result`." },
          expected: "progress: 100%\nreached\nnext: Call `submit_result`.",
        },
        {
          name: "create_todo",
          data: { id: 15, warning: "too many" },
          expected: "#15\nwarning: too many",
        },
        { name: "ask_user", data: { id: 16, note: "Pending" }, expected: "#16\nnote:\nPending" },
        {
          name: "answer_question",
          data: { ok: true, sourceUnavailable: true },
          expected: "ok\nthe asker is no longer available; the answer was stored",
        },
        {
          name: "update_finding",
          data: {
            ref: "unc://p/validation/7/1",
            outcome: "updated",
            successor_ref: "unc://p/validation/7/2",
          },
          expected: "unc://p/validation/7/1\tupdated\tsuperseded by unc://p/validation/7/2",
        },
      ];
      for (const item of cases)
        expect(renderToolResult(item.name, item.data, session, item.presentation), item.name).toBe(
          item.expected,
        );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
