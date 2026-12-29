import { seedClientMcpAgent } from "../helpers/client-mcp-agent-fixture";
import { fixtureCodePin } from "../helpers/fixtures";
import { Pool } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { ensureManagerTask } from "@/server/engine/manager-provisioning";
import { generatePat } from "@/server/mcp/pat";
import {
  withRuntimeMcpMutationFence,
  withRuntimeMcpMemoryMutationFence,
  withRuntimeMcpStagedMemoryMutationFence,
  withRuntimeMcpIoMutationPhases,
} from "@/server/mcp/mutation-authority";
import { submitResult } from "@/server/engine/results/service";
import { resultRequestHash } from "@/server/engine/results/hash";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { POLL_LOOP_THRESHOLD } from "@/server/mcp/poll-loop";
import {
  agents,
  documents,
  memories,
  pendingAgentInputs,
  plans,
  resultAttempts,
  taskEffects,
  taskStates,
  tasks,
  todos,
  validationRounds,
  validations,
  projects,
  userApiTokens,
  pollGuardrailEpisodes,
  memoryStages,
  documentProposals,
  documentRevisions,
  forkSpawnAttempts,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { seedValidationRound } from "../helpers/validation-v2-schema";
import { citableDocument } from "../helpers/document-grant-fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

interface ToolResponse {
  result?: {
    content: { type: string; text: string }[];
    isError?: boolean;
    _meta?: { "unc/refusal"?: boolean };
  };
  error?: { message: string };
}

async function callTool(
  token: string,
  name: string,
  args: Record<string, JsonValue> = {},
  client: "mem" | "doc" | "workers" | "todos" | undefined = [
    "add_worker",
    "fork_agent",
    "stop_agent",
    "list_agents",
  ].includes(name)
    ? "workers"
    : [
          "assign",
          "create_todo",
          "answer_question",
          "resolve_blocker",
          "complete_todo",
          "finish_assignment",
          "list_todos",
          "get_todo",
          "raise_blocker",
        ].includes(name)
      ? "todos"
      : undefined,
): Promise<ToolResponse> {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(client ? { "x-unc-client": client } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  return response.json() as Promise<ToolResponse>;
}

function tokenFor(
  s: ScaffoldResult,
  role: "coordinator" | "worker",
  agent = role === "coordinator" ? s.coordinator : s.worker,
) {
  if (!agent) throw new Error("MCP agent fixture missing");
  return signMcpJwt(
    {
      sub: agent.wireName,
      task: formatTaskSessionClaimForTest(s.taskNumber),
      projectId: s.projectId,
      role,
      executionGeneration: 0,
    },
    getMcpJwtSecret(),
  );
}

async function setPaused(db: TestDb, s: Pick<ScaffoldResult, "taskId" | "userId">, paused = true) {
  await db
    .update(taskStates)
    .set({
      pausedAt: paused ? new Date("2026-11-12T12:00:00Z") : null,
      pausedBy: paused ? s.userId : null,
    })
    .where(eq(taskStates.taskId, s.taskId));
}

async function executionSnapshot(db: TestDb) {
  return Promise.all([
    db.select().from(agents).orderBy(agents.id),
    db.select().from(tasks).orderBy(tasks.id),
    db.select().from(taskStates).orderBy(taskStates.taskId),
    db.select().from(todos).orderBy(todos.id),
    db.select().from(plans).orderBy(plans.id),
    db.select().from(validations).orderBy(validations.id),
    db.select().from(validationRounds).orderBy(validationRounds.id),
    db.select().from(resultAttempts).orderBy(resultAttempts.id),
    db.select().from(taskEffects).orderBy(taskEffects.id),
    db.select().from(pendingAgentInputs).orderBy(pendingAgentInputs.id),
    db.select().from(documents).orderBy(documents.id),
    db.select().from(memories).orderBy(memories.id),
    db.select().from(projects).orderBy(projects.id),
    db.select().from(memoryStages).orderBy(memoryStages.id),
    db.select().from(documentProposals).orderBy(documentProposals.id),
    db.select().from(documentRevisions).orderBy(documentRevisions.id),
    db.select().from(forkSpawnAttempts).orderBy(forkSpawnAttempts.attemptId),
  ]);
}

async function createOwnedTask(db: TestDb, s: ScaffoldResult, number: number, goal = false) {
  const id = ulid();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      ...(goal ? await fixtureCodePin(db, s.projectId) : {}),
      id,
      projectId: s.projectId,
      workflowId: s.workflowId,
      number,
      slug: `child-${number}`,
      title: "Owned child",
      content: "Child work",
      createdBy: s.userId,
      relatedTaskId: s.taskId,
      ...(goal ? { goalTaskId: s.taskId, parentTaskId: s.taskId } : {}),
      kind: "regular",
      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `pause-test-child:${id}`,
    ingress: "mcp_agent",
    receipt: { scope: "project", scopeId: s.projectId },
  });
  return { id, ref: `unc://${s.projectSlug}/task/${number}` };
}

function expectPaused(
  response: ToolResponse,
  role: "coordinator" | "worker",
  context: string,
  machine = false,
) {
  expect(response.error, context).toBeUndefined();
  expect(response.result?.isError, context).toBe(true);
  const message = `Task paused by user. ${role === "worker" ? "Use `todos raise --content TEXT`" : "ask_user"} if you are blocked`;
  expect(response.result?.content[0]?.text, context).toBe(
    machine ? JSON.stringify({ error: message }) : `error: ${message}`,
  );
}

function expectSuccess(response: ToolResponse) {
  expect(response.error).toBeUndefined();
  expect(response.result?.isError, JSON.stringify(response)).not.toBe(true);
  expect(response.result?.content.length).toBeGreaterThan(0);
}

describe("MCP user pause endpoint gate", () => {
  it("retries the phase-one transaction without replaying external I/O", async () => {
    const { db, pglite } = await createTestDatabase();
    // Select the production fence branch while keeping all queries on PGlite.
    const pool = new Pool();
    const fencedDb = new Proxy(db, {
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- Transparent database proxy forwards Drizzle members.
      get(target, property): unknown {
        if (property === "$client") return pool;
        return Reflect.get(target, property);
      },
    });
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: "phase-one-incarnation" })
        .where(eq(agents.id, s.coordinator.id));
      const session = buildMcpSession(s, "coordinator", { runtimeId });
      let locks = 0;
      const io = vi.fn(() => Promise.resolve("accepted"));
      const afterRevalidate = vi.fn(() => Promise.resolve());
      await expect(
        withRuntimeMcpIoMutationPhases(fencedDb, session, "accept", io, {
          beforeTaskLock: () => {
            locks += 1;
            if (locks === 1) throw Object.assign(new Error("lock timeout"), { code: "55P03" });
            return Promise.resolve();
          },
          afterRevalidate,
        }),
      ).resolves.toBe("accepted");
      expect(locks).toBe(3);
      expect(io).toHaveBeenCalledOnce();
      expect(afterRevalidate).toHaveBeenCalledOnce();
    } finally {
      await pool.end();
      await destroyTestDatabase(pglite);
    }
  });

  it("freshly checks direct generic, memory preparation, staged-memory and I/O fences, not a cached session", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const session = buildMcpSession(s, "coordinator");
      expect(session.taskState.pausedAt).toBeNull();
      await setPaused(db, s);
      const mutate = vi.fn(() => Promise.resolve("must not run"));
      const prepare = vi.fn(() => Promise.resolve({ value: "must not prepare" }));
      const owners = vi.fn(() => Promise.resolve());
      const before = await executionSnapshot(db);
      await expect(withRuntimeMcpMutationFence(db, session, "assign", mutate)).rejects.toThrow(
        "Task paused by user.",
      );
      await expect(
        withRuntimeMcpMemoryMutationFence(db, session, "save_memory", prepare, mutate),
      ).rejects.toThrow("Task paused by user.");
      await expect(
        withRuntimeMcpStagedMemoryMutationFence(db, session, mutate, owners),
      ).rejects.toThrow("Task paused by user.");
      await expect(
        withRuntimeMcpIoMutationPhases(db, session, "run_dev_server", mutate),
      ).rejects.toThrow("Task paused by user.");
      expect(prepare).not.toHaveBeenCalled();
      expect(mutate).not.toHaveBeenCalled();
      expect(await executionSnapshot(db)).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks memory pause after preparation before committing through the direct fallback", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const session = buildMcpSession(s, "coordinator", { source: "client_mcp" });
      const mutate = vi.fn(() => Promise.resolve("must not commit"));
      const prepare = async () => {
        await setPaused(db, s);
        return { value: "prepared" };
      };
      await expect(
        withRuntimeMcpMemoryMutationFence(db, session, "save_memory", prepare, mutate),
      ).rejects.toThrow("Task paused by user.");
      expect(mutate).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    ["read", "", "path", true],
    ["read", "/tmp/original", "path", false],
    ["accept", "", "path", false],
    ["read", "", "generation", false],
    ["read", "", "incarnation", false],
  ] as const)("fences %s initial path %s on %s change", async (tool, initial, changed, allowed) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({
          runtimeId,
          turnIncarnationId: "initial-incarnation",
          worktreePath: initial,
        })
        .where(eq(agents.id, s.coordinator.id));
      const session = buildMcpSession(s, "coordinator", { runtimeId });
      const operation = withRuntimeMcpIoMutationPhases(db, session, tool, async () => {
        await db
          .update(agents)
          .set({
            worktreePath: "/tmp/assigned",
            ...(changed === "generation"
              ? { executionGeneration: session.executionGeneration + 1 }
              : {}),
            ...(changed === "incarnation" ? { turnIncarnationId: "replacement-incarnation" } : {}),
          })
          .where(eq(agents.id, s.coordinator.id));
        return "materialized";
      });
      if (allowed) await expect(operation).resolves.toBe("materialized");
      else
        await expect(operation).rejects.toThrow(
          /worktree assignment changed|generation changed|incarnation changed/,
        );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rechecks pause after I/O and refuses its post-I/O write even when phase one was unpaused", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: "phase-one-incarnation" })
        .where(eq(agents.id, s.coordinator.id));
      const session = buildMcpSession(s, "coordinator", { runtimeId });
      const afterRevalidate = vi.fn(() => Promise.resolve());
      const io = vi.fn(async () => {
        await setPaused(db, s);
        return "read complete";
      });
      await expect(
        withRuntimeMcpIoMutationPhases(db, session, "accept", io, { afterRevalidate }),
      ).rejects.toThrow("Task paused by user.");
      expect(io).toHaveBeenCalledOnce();
      expect(afterRevalidate).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "native Result authorization refuses pause before fresh/replayed=%s submission",
    async (replay) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running" });
        const seeded = replay ? await seedSubmittedResultV2(db, s.taskId) : null;
        const request = {
          commandId: seeded ? `fixture-submitted-result:${seeded.attemptId}` : "new-paused-result",
          summary: "Paused submission",
          include: [],
        };
        if (seeded)
          await db
            .update(resultAttempts)
            .set({ requestHash: resultRequestHash(request) })
            .where(eq(resultAttempts.id, seeded.attemptId));
        await setPaused(db, s);
        const before = await executionSnapshot(db);
        await expect(
          submitResult(
            db,
            {
              taskId: s.taskId,
              projectId: s.projectId,
              coordinatorAgentId: s.coordinator.id,
              executionGeneration: 0,
            },
            request,
          ),
        ).rejects.toThrow("Task paused by user.");
        expect(await executionSnapshot(db)).toEqual(before);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("leaves an unrelated manager PAT unblocked but refuses writes on its own paused manager task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const manager = await ensureManagerTask(db, { userId: s.userId, projectId: s.projectId });
      const agent = await seedClientMcpAgent(db, {
        taskId: manager.id,
        roleId: s.coordinatorRoleId,
        agentConfig: { type: "claude", model: "none" },
      });
      const pat = generatePat();
      const document = await citableDocument(db, s);
      const revision = `${document.wire}-${document.version}`;
      await db.insert(userApiTokens).values({
        id: ulid(),
        userId: s.userId,
        accountId: s.accountId,
        projectId: s.projectId,
        agentId: agent.id,
        label: "Pause policy PAT",
        tokenPrefix: pat.prefix,
        tokenLastFour: pat.lastFour,
        tokenHash: pat.hash,
      });
      await setPaused(db, s);
      expectSuccess(
        await callTool(pat.raw, "set_project_description", {
          description: "Unrelated pause is not a project freeze",
        }),
      );
      await setPaused(db, { taskId: manager.id, userId: s.userId });
      const before = await executionSnapshot(db);
      expectPaused(
        await callTool(pat.raw, "set_project_description", { description: "Must not write" }),
        "coordinator",
        "manager PAT",
      );
      expect(await executionSnapshot(db)).toEqual(before);
      expectSuccess(await callTool(pat.raw, "list_tasks"));
      expectSuccess(await callTool(pat.raw, "read", { ref: revision }));
      expectSuccess(await callTool(pat.raw, "diff_document", { ref: revision, against: revision }));
      await setPaused(db, { taskId: manager.id, userId: s.userId }, false);
      expectSuccess(
        await callTool(pat.raw, "set_project_description", { description: "Manager resumed" }),
      );
      expect(
        await db
          .select({ description: projects.description })
          .from(projects)
          .where(eq(projects.id, s.projectId)),
      ).toEqual([{ description: "Manager resumed" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["cancel_task", "cancel_child"] as const)(
    "preserves authorized %s while the source task is paused",
    async (tool) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
        if (tool === "cancel_child")
          await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, s.taskId));
        const child = await createOwnedTask(db, s, 2, tool === "cancel_child");
        await setPaused(db, s);
        const token = await tokenFor(s, "coordinator");
        expectSuccess(
          await callTool(
            token,
            tool,
            tool === "cancel_task" ? { task_id: child.ref } : { ref: child.ref },
          ),
        );
        expect(
          await db
            .select({ phase: taskStates.phase, outcome: taskStates.outcome })
            .from(taskStates)
            .where(eq(taskStates.taskId, child.id)),
        ).toEqual([{ phase: "closed", outcome: "abandoned" }]);
        expect(
          await db
            .select({ pausedBy: taskStates.pausedBy })
            .from(taskStates)
            .where(eq(taskStates.taskId, s.taskId)),
        ).toEqual([{ pausedBy: s.userId }]);
        const unrelated = await callTool(
          token,
          tool,
          tool === "cancel_task"
            ? { task_id: `unc://${s.projectSlug}/task/999` }
            : { ref: `unc://${s.projectSlug}/task/999` },
        );
        expect(unrelated.result?.isError).toBe(true);
        expect(unrelated.result?.content[0]?.text).not.toContain("Task paused by user.");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("refuses validator mutations for own task, reviewed target and target-goal pauses without losing its pass", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const host = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
      const topology = await createValidatorTopology(db, host, { count: 1 });
      const validator = topology.validators[0];
      if (!validator) throw new Error("validator fixture missing");
      const goal = await scaffoldTask(db, {
        accountId: host.accountId,
        userId: host.userId,
        taskNumber: 2,
        taskSlug: "review-goal",
        withWorker: false,
      });
      await db
        .update(tasks)
        .set({
          ...(await fixtureCodePin(db, host.projectId)),
          projectId: host.projectId,
          kind: "goal",
        })
        .where(eq(tasks.id, goal.taskId));
      const child = await scaffoldTask(db, {
        accountId: host.accountId,
        userId: host.userId,
        taskNumber: 3,
        taskSlug: "review-target",
        withWorker: false,
      });
      await db
        .update(tasks)
        .set({
          ...(await fixtureCodePin(db, host.projectId)),
          projectId: host.projectId,
          goalTaskId: goal.taskId,
          parentTaskId: goal.taskId,
          relatedTaskId: goal.taskId,
        })
        .where(eq(tasks.id, child.taskId));
      const result = await seedSubmittedResultV2(db, child.taskId);
      const round = await seedValidationRound(
        db,
        { ...child, projectId: host.projectId },
        {
          target: {
            targetKind: "result",
            resultId: result.resultId,
            attemptId: result.attemptId,
          },
          passes: [
            {
              kind: "result",
              requestedRoleId: validator.roleId,
              requestedRoleSlug: validator.roleName,
              validatorAgentId: validator.agent.id,
              validatorExecutionGeneration: 0,
              purpose: "fresh",
              isReverification: false,
              requesterKind: "coordinator",
              status: "running",
            },
          ],
        },
      );
      const pass = round.passes[0];
      if (!pass) throw new Error("validation pass fixture missing");
      const todoId = ulid();
      await db.insert(todos).values({
        id: todoId,
        taskId: child.taskId,
        seq: 1,
        content: "Review child",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: validator.agent.id,
      });
      await db
        .update(validations)
        .set({ assignmentTodoId: todoId })
        .where(eq(validations.id, pass.id));
      // `read` materializes on the validator's runtime.
      const { runtimeId } = await createTestRuntime(db, { accountId: host.accountId });
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: "validator-incarnation" })
        .where(eq(agents.id, validator.agent.id));
      const token = await tokenFor(host, "worker", validator.agent);
      const reviewedTask = { ref: `unc://${host.projectSlug}/task/${String(child.taskNumber)}` };
      expectSuccess(await callTool(token, "read", reviewedTask));
      for (const scope of [host, child, goal]) {
        await setPaused(db, scope);
        const before = await executionSnapshot(db);
        expectPaused(
          await callTool(token, "complete_validation", {
            summary: "Do not complete paused review",
          }),
          "worker",
          scope.taskId,
        );
        expect(await executionSnapshot(db)).toEqual(before);
        expectSuccess(await callTool(token, "read", reviewedTask));
        expect(
          await db
            .select({ status: validations.status })
            .from(validations)
            .where(and(eq(validations.id, pass.id), eq(validations.assignmentTodoId, todoId))),
        ).toEqual([{ status: "running" }]);
        await setPaused(db, scope, false);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses coordinator writes across plain, phased, memory, Result and runtime-I/O runners without side effects", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "working" });
      await createValidatorTopology(db, s, { count: 1 });
      await db.update(tasks).set({ validationEffort: "light" }).where(eq(tasks.id, s.taskId));
      const token = await tokenFor(s, "coordinator");
      await setPaused(db, s);
      const before = await executionSnapshot(db);
      const cases: [string, Record<string, JsonValue>][] = [
        ["assign", { agent_id: "worker", content: "Must stay unassigned" }],
        ["add_worker", { agent_id: "worker", n: 1, assignments: ["Must not launch"] }],
        ["fork_agent", { source_agent_id: "worker", n: 1, assignments: ["Must not fork"] }],
        ["create_todo", { content: "Must not be persisted" }],
        ["stop_agent", { agent_id: "worker" }],
        ["answer_question", { id: 1, answer: "Must not answer" }],
        ["resolve_blocker", { id: 1, resolution: "Must not resolve" }],
        ["submit_plan", { current_plan: null, path: "A plan that must not be stored" }],
        ["submit_result", { command_id: "paused-result", summary: "Must not submit" }],
        ["run_dev_server", { command: "pnpm dev", cwd: "/w1" }],
      ];
      for (const [tool, args] of cases) {
        const response = await callTool(token, tool, args);
        expectPaused(response, "coordinator", tool);
        if (["assign", "add_worker", "fork_agent", "stop_agent"].includes(tool)) {
          expect(response.result?._meta?.["unc/refusal"], tool).toBe(true);
        }
      }
      expectPaused(
        await callTool(
          token,
          "save_memory",
          {
            description: "A durable observation",
            kind: "test",
            content: "Must not save",
          },
          "mem",
        ),
        "coordinator",
        "save_memory via mem client",
        true,
      );
      expectPaused(
        await callTool(
          token,
          "create_document",
          {
            title: "No document",
            body: "Must not save",
            rationale: "Pause guard",
          },
          "doc",
        ),
        "coordinator",
        "create_document via doc client",
        true,
      );
      expect(await executionSnapshot(db)).toEqual(before);
      await setPaused(db, s, false);
      expectSuccess(await callTool(token, "create_todo", { content: "Accepted after resume" }));
      expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["regular", "goal", "collab"] as const)(
    "does not exempt paused %s coordinators",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { taskStatus: "running", coordinatorState: "working" });
        await db.update(tasks).set({ kind }).where(eq(tasks.id, s.taskId));
        await setPaused(db, s);
        const token = await tokenFor(s, "coordinator");
        expectPaused(
          await callTool(token, "create_todo", { content: "No todo" }),
          "coordinator",
          kind,
        );
        if (kind === "goal") {
          expectPaused(
            await callTool(token, "create_child", {
              user_managed: false,
              title: "No child",
              assignment: "No work",
              workflow: "worker",
            }),
            "coordinator",
            "create_child",
          );
        }
        expect(await db.select().from(todos).where(eq(todos.taskId, s.taskId))).toHaveLength(0);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("uses worker blocker wording and keeps stopped-worker mutations refused", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", workerState: "unknown" });
      await setPaused(db, s);
      const token = await tokenFor(s, "worker");
      const before = await executionSnapshot(db);
      for (const [tool, args] of [
        ["create_todo", { content: "No work" }],
        ["complete_todo", { id: 1 }],
        ["finish_assignment", { id: 1, outcome: "No completion" }],
        ["answer_question", { id: 1, answer: "No answer" }],
      ] satisfies [string, Record<string, JsonValue>][]) {
        expectPaused(await callTool(token, tool, args), "worker", tool);
      }
      expect(await executionSnapshot(db)).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("preserves reads and minimal get_todo acknowledgment without spawning or draining stored chat", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      if (!s.worker) throw new Error("worker missing");
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
      });
      await db
        .update(agents)
        .set({ runtimeId, turnIncarnationId: "paused-read-incarnation" })
        .where(eq(agents.taskId, s.taskId));
      const todoId = ulid();
      await db.insert(todos).values({
        id: todoId,
        taskId: s.taskId,
        seq: 1,
        content: "Retained assignment",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: s.worker.id,
        createdByAgentId: s.coordinator.id,
      });
      await db.insert(pendingAgentInputs).values([
        {
          id: "assignment-input",
          taskId: s.taskId,
          targetAgentId: s.worker.id,
          kind: "assignment",
          refId: todoId,
          payload: "Retained assignment",
        },
        {
          id: "stored-chat",
          taskId: s.taskId,
          targetAgentId: s.worker.id,
          kind: "user_chat",
          payload: "Read after resume",
        },
      ]);
      await setPaused(db, s);
      const token = await tokenFor(s, "worker");
      expectSuccess(await callTool(token, "list_todos"));
      expectSuccess(await callTool(await tokenFor(s, "coordinator"), "list_agents"));
      const read = await callTool(token, "read", {
        ref: `unc://${s.projectSlug}/task/${s.taskNumber}`,
      });
      expectSuccess(read);
      expectSuccess(await callTool(token, "get_todo", { id: 1, summary_only: true }));
      expect(await db.select().from(pendingAgentInputs)).toMatchObject([
        { id: "stored-chat", dispatchClaimedAt: null },
      ]);
      expect(await db.select().from(todos).where(eq(todos.id, todoId))).toMatchObject([
        { completed: false },
      ]);
      const effects = await db.select().from(taskEffects).where(eq(taskEffects.taskId, s.taskId));
      expect(
        effects.filter((effect) =>
          ["runtime_spawn", "runtime_wake", "runtime_input"].includes(effect.effectKind),
        ),
      ).toHaveLength(0);
      expect(
        await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)),
      ).toMatchObject([{ pausedBy: s.userId }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps ask_user and raise_blocker usable while other mutation paths are frozen", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running" });
      await setPaused(db, s);
      expectSuccess(
        await callTool(await tokenFor(s, "coordinator"), "ask_user", {
          user: "user_testuser",
          questions: [{ content: "Please resolve the pause" }],
        }),
      );
      expectSuccess(
        await callTool(await tokenFor(s, "worker"), "raise_blocker", {
          content: "Need an unblock decision",
        }),
      );
      const coordinatorToken = await tokenFor(s, "coordinator");
      for (let poll = 0; poll <= POLL_LOOP_THRESHOLD; poll++) {
        expectSuccess(await callTool(coordinatorToken, "list_agents"));
      }
      expect(await db.select().from(pollGuardrailEpisodes)).toHaveLength(0);
      const rows = await db.select().from(todos).where(eq(todos.taskId, s.taskId));
      expect(rows.map((row) => row.kind).sort()).toEqual(["blocker", "question"]);
      expect(rows.map((row) => row.content)).toEqual(
        expect.arrayContaining(["Please resolve the pause", "Need an unblock decision"]),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
