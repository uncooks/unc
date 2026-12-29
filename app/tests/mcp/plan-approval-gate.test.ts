import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { describe, expect, it, beforeAll, beforeEach, vi } from "vitest";
import { eq } from "drizzle-orm";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { taskStates, tasks } from "@/server/db/schema";
import * as routedTaskStart from "@/server/engine/routed-task-start";
import { planGateError } from "@/server/mcp/plan-gate";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { actionCredentials, taskActionsContext } from "../helpers/action-envelope";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldDevTaskHandoff } from "../helpers/dev-task";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { connectResultProbeRuntime, resultProbeConnected } from "../helpers/result-probe-runtime";
import { isRuntimeConnected } from "@/server/runtime/connection";

// `submit_result` refuses a runtime agent whose runtime is not connected
// before it reaches the planning refusal under test.
vi.mock("@/server/runtime/connection", { spy: true });

beforeAll(async () => {
  const connection = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  vi.mocked(isRuntimeConnected).mockImplementation(
    resultProbeConnected(connection.isRuntimeConnected),
  );
});

beforeEach(() => {
  process.env.VITEST = "true";
});

interface McpTextContent {
  type: string;
  text: string;
}

interface McpToolResponse {
  result?: { content: McpTextContent[]; isError?: boolean; _meta?: { "unc/refusal"?: boolean } };
  error?: { message: string };
}

type ToolArgs = Record<string, string | number | boolean | Record<string, string | string[]>[]>;

async function callTool(
  token: string,
  toolName: string,
  args: ToolArgs = {},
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
        ...(toolName === "stop_agent"
          ? { "x-unc-client": "workers" }
          : ["assign", "ask_agent", "create_todo", "finish_assignment"].includes(toolName)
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

function isErrorResponse(body: McpToolResponse): boolean {
  const content = body.result?.content[0];
  if (content?.type !== "text") return false;
  return body.result?.isError === true && content.text.startsWith("error: ");
}

describe("plan-approval MCP gate", () => {
  it("blocks assign when requirePlanApproval=true and taskStatus=planning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 10,
        taskSlug: "task-10",
        requirePlanApproval: true,
        taskStatus: "planning",
        coordinatorState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(10),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "assign", {
        agent_id: s.worker?.wireName ?? "worker",
        content: "do some coding",
      });
      expect(isErrorResponse(body)).toBe(true);
      const text = body.result?.content[0]?.text ?? "";
      expect(text).toMatch(/plan must be approved/i);
      expect(body.result?._meta?.["unc/refusal"]).toBe(true);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admits finish_assignment when requirePlanApproval=true and taskStatus=planning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 11,
        taskSlug: "task-11",
        requirePlanApproval: true,
        taskStatus: "planning",
        workerState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.worker?.wireName ?? "worker",
          task: formatTaskSessionClaimForTest(11),
          projectId: s.projectId,
          role: "worker",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "finish_assignment", {
        id: 1,
        outcome: "done",
      });
      expect(isErrorResponse(body)).toBe(true);
      const text = body.result?.content[0]?.text ?? "";
      expect(text).not.toMatch(/plan must be approved|plan validation must complete/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("admits stop_agent when requirePlanApproval=true and taskStatus=planning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 12,
        taskSlug: "task-12",
        requirePlanApproval: true,
        taskStatus: "planning",
        coordinatorState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(12),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "stop_agent", {
        agent_id: s.worker?.wireName ?? "worker",
      });
      const text = body.result?.content[0]?.text ?? "";
      expect(text).not.toMatch(/plan must be approved|plan validation must complete/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows assign when taskStatus=running (plan approved)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 13,
        taskSlug: "task-13",
        requirePlanApproval: true,
        taskStatus: "running",
        coordinatorState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(13),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "assign", {
        agent_id: s.worker?.wireName ?? "worker",
        content: "do some coding",
      });
      // Not blocked by the gate — may fail for other reasons (runtime not connected)
      // but the error should NOT be the plan-approval message
      const text = body.result?.content[0]?.text ?? "";
      expect(text).not.toMatch(/plan must be approved/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("allows assign when requirePlanApproval=false regardless of taskStatus", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 14,
        taskSlug: "task-14",
        requirePlanApproval: false,
        taskStatus: "planning",
        coordinatorState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(14),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "assign", {
        agent_id: s.worker?.wireName ?? "worker",
        content: "do some coding",
      });
      const text = body.result?.content[0]?.text ?? "";
      expect(text).not.toMatch(/plan must be approved/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    {
      label: "approval off, validation off",
      taskNumber: 15,
      requirePlanApproval: false,
      validationEffort: "off" as const,
      expected:
        "`create_task` is refused while the task is in planning. Submit your plan with `submit_plan` first.",
    },
    {
      label: "approval on",
      taskNumber: 21,
      requirePlanApproval: true,
      validationEffort: "off" as const,
      expected:
        "`create_task` is refused while the task is in planning. Submit your plan with `submit_plan` first; the task moves to execution once the plan is approved.",
    },
    {
      label: "validation on",
      taskNumber: 22,
      requirePlanApproval: false,
      validationEffort: "light" as const,
      expected:
        "`create_task` is refused while the task is in planning. Submit your plan with `submit_plan` first; the task moves to execution once plan validation passes.",
    },
  ])(
    "blocks create_task in planning ($label)",
    async ({ taskNumber, requirePlanApproval, validationEffort, expected }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, {
          withWorker: false,
          taskNumber,
          taskSlug: `task-${String(taskNumber)}`,
          requirePlanApproval,
          taskStatus: "planning",
          coordinatorState: "idle",
        });
        await db.update(tasks).set({ validationEffort }).where(eq(tasks.id, s.taskId));
        const token = await signMcpJwt(
          {
            sub: s.coordinator.wireName,
            task: formatTaskSessionClaimForTest(taskNumber),
            projectId: s.projectId,
            role: "coordinator",
            executionGeneration: 0,
          },
          getMcpJwtSecret(),
        );
        const body = await callTool(token, "create_task", {
          slug: "sub-task",
          title: "A sub task",
          content: "Some content",
        });
        expect(isErrorResponse(body)).toBe(true);
        const error = body.result?.content[0]?.text.replace(/^error: /u, "");
        expect(error).toBe(expected);
        const created = await db.select({ id: tasks.id }).from(tasks);
        expect(created).toHaveLength(1);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("admits create_task once the task is executing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 23,
        taskSlug: "task-23",
        requirePlanApproval: false,
        taskStatus: "running",
        coordinatorState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(23),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "create_task", {
        slug: "sub-task",
        title: "A sub task",
        content: "Some content",
      });
      expect(isErrorResponse(body)).toBe(false);
      const created = await db.select({ id: tasks.id }).from(tasks);
      expect(created).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses submit_result in planning with the submit_plan way out", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 24,
        taskSlug: "task-24",
        requirePlanApproval: false,
        taskStatus: "planning",
        coordinatorState: "idle",
      });
      await connectResultProbeRuntime(db, s.coordinator.id);
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(24),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "submit_result", {
        command_id: "result-in-planning",
        summary: "Did the work while planning",
      });
      expect(isErrorResponse(body)).toBe(true);
      const error = body.result?.content[0]?.text.replace(/^error: /u, "");
      expect(error).toBe(
        "`submit_result` is refused while the task is in planning. Submit your plan with `submit_plan` first.",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT block submit_plan when requirePlanApproval=true and taskStatus=planning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 16,
        taskSlug: "task-16",
        requirePlanApproval: true,
        taskStatus: "planning",
        coordinatorState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(16),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "submit_plan", {
        path: "# My plan\n\nDo the thing.",
        current_plan: "null",
      });
      const text = body.result?.content[0]?.text ?? "";
      expect(text).not.toMatch(/plan must be approved/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("blocks create_todo when requirePlanApproval=true and taskStatus=planning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 17,
        taskSlug: "task-17",
        requirePlanApproval: true,
        taskStatus: "planning",
        coordinatorState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(17),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "create_todo", { content: "track my progress" });
      expect(isErrorResponse(body)).toBe(true);
      const text = body.result?.content[0]?.text ?? "";
      expect(text).toMatch(/plan must be approved/i);
      expect(body.result?._meta?.["unc/refusal"]).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT block ask_user when requirePlanApproval=true and taskStatus=planning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: false,
        taskNumber: 18,
        taskSlug: "task-18",
        requirePlanApproval: true,
        taskStatus: "planning",
        coordinatorState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(18),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "ask_user", {
        user: "user_testuser",
        questions: [{ content: "What should I prioritize?" }],
      });
      const text = body.result?.content[0]?.text ?? "";
      expect(text).not.toMatch(/plan must be approved/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does NOT block ask_agent when requirePlanApproval=true and taskStatus=planning", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 19,
        taskSlug: "task-19",
        requirePlanApproval: true,
        taskStatus: "planning",
        coordinatorState: "idle",
        workerState: "idle",
      });
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(19),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "ask_agent", {
        agent_id: s.worker?.wireName ?? "worker",
        content: "Can you clarify the requirements?",
      });
      const text = body.result?.content[0]?.text ?? "";
      expect(body.result?.isError, text).toBeUndefined();
      expect(text).toMatch(/^#[1-9]\d*(?:\tqueued)?$/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("blocks assign when validation effort is on even if requirePlanApproval=false (held in planning)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, {
        withWorker: true,
        taskNumber: 20,
        taskSlug: "task-20",
        requirePlanApproval: false,
        taskStatus: "planning",
        coordinatorState: "idle",
      });
      await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, s.taskId));
      const token = await signMcpJwt(
        {
          sub: s.coordinator.wireName,
          task: formatTaskSessionClaimForTest(20),
          projectId: s.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const body = await callTool(token, "assign", {
        agent_id: s.worker?.wireName ?? "worker",
        content: "do some coding",
      });
      expect(isErrorResponse(body)).toBe(true);
      const text = body.result?.content[0]?.text ?? "";
      expect(text).toMatch(/plan validation must complete/i);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("collab facilitator create_child plan gate", () => {
  const policy = {
    phase: "plan" as const,
    planGate: "authoring",
    requirePlanApproval: true,
    validationEffort: "off",
  };

  it("refuses create_child in planning for a collab facilitator only", () => {
    expect(planGateError("create_child", { ...policy, childParent: "collab" })).toBe(
      "`create_child` is refused while the task is in planning. Submit your plan with `submit_plan` first; the task moves to execution once the plan is approved.",
    );
    expect(planGateError("create_child", { ...policy, childParent: "goal" })).toBeNull();
    expect(
      planGateError("create_child", { ...policy, phase: "execute", childParent: "collab" }),
    ).toBeNull();
  });

  it("creates children only after each approved Plan, including after Return to planning", async () => {
    const { db, pglite } = await createTestDatabase();
    vi.spyOn(routedTaskStart, "startRoutedTask").mockResolvedValue("waiting");
    try {
      const f = await scaffoldDevTaskHandoff(db);
      const taskId = f.source.taskId;
      const [opted] = await updateTaskPolicy(db, taskId, { requirePlanApproval: true });
      expect(opted?.executionPolicy).toMatchObject({ startMode: "plan", planApproval: true });
      await db
        .update(taskStates)
        .set({ phase: "plan", planGate: "authoring", cycle: 1 })
        .where(eq(taskStates.taskId, taskId));
      const [task] = await db
        .select({ number: tasks.number })
        .from(tasks)
        .where(eq(tasks.id, taskId));
      const token = await signMcpJwt(
        {
          sub: f.source.coordinator.wireName,
          task: formatTaskSessionClaimForTest(must(task, "source task").number),
          projectId: f.source.projectId,
          role: "coordinator",
          executionGeneration: 0,
        },
        getMcpJwtSecret(),
      );
      const children = async () =>
        (await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.parentTaskId, taskId)))
          .length;
      const createChild = (title: string) =>
        callTool(
          token,
          "create_child",
          { title, assignment: "Build this feature", workflow: "W", project: f.target.projectSlug },
          title,
        );
      const refusal = async (title: string) =>
        (await createChild(title)).result?.content[0]?.text.replace(/^error: /u, "");
      const owner = taskOrchestrationRouter.createCaller(
        taskActionsContext(db, f.source.userId, f.source.accountId),
      );
      let currentPlan = "null";
      const submitAndApprove = async (plan: string) => {
        const submitted = await callTool(
          token,
          "submit_plan",
          { path: plan, current_plan: currentPlan },
          plan,
        );
        currentPlan = submitted.result?.content[0]?.text ?? "";
        expect(currentPlan).toMatch(/\/plan\/\d+-\d+$/u);
        expect(await refusal("Too early")).toBe(
          "`create_child` is refused while the task is in planning. Your plan is submitted; retry once the task moves to execution.",
        );
        await owner.approvePlan({
          projectId: f.source.projectId,
          taskId,
          ...(await actionCredentials(db, taskId, "approve_plan")),
        });
      };

      expect(await refusal("Before plan")).toBe(
        "`create_child` is refused while the task is in planning. Submit your plan with `submit_plan` first; the task moves to execution once the plan is approved.",
      );
      await submitAndApprove("# Plan\n\nOne child for the feature.");
      expect(isErrorResponse(await createChild("Feature"))).toBe(false);
      expect(await children()).toBe(1);

      await owner.requestReplanning({
        projectId: f.source.projectId,
        taskId,
        instructions: "Add a docs child",
        ...(await actionCredentials(db, taskId, "request_replanning")),
      });
      expect(await refusal("Docs early")).toMatch(
        /^`create_child` is refused while the task is in planning\./u,
      );
      await submitAndApprove("# Plan\n\nAdd a docs child.");
      expect(isErrorResponse(await createChild("Docs"))).toBe(false);
      expect(await children()).toBe(2);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});
