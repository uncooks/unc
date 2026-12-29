import { attachFixtureRepository } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import type { RawData } from "ws";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  activeAgentsSignal,
  signalEnvelope,
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
/**
 * End-to-end flow test with mocked runtime.
 *
 * Traces the full lifecycle:
 *   task created → coordinator spawned → plan submitted/rejected/approved →
 *   workers pre-created → workers started → progress todos → blocker →
 *   delegation → resolution → all idle → auto-review
 *
 * Gaps are asserted inline — each GAP comment marks a place where the spec
 * says X but the code does Y.
 */
import { describe, expect, it, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import WebSocket from "../helpers/runtime-test-websocket";
import {
  agents,
  members,
  pendingAgentInputs,
  plans,
  projects,
  roles,
  runtimes,
  tasks,
  todos,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";

import { mcpSubmitPlan, preCreateWorkflowAgents } from "@/server/engine/plan";
import { mcpAssign, mcpRaiseBlocker } from "@/server/engine/todo-create";
import {
  mcpCreateTodo,
  mcpCompleteTodo,
  mcpFinishAssignment,
  mcpResolveBlocker,
} from "@/server/engine/todos";
import { handleTaskQuiescence } from "@/server/engine/review";
import { resolveTaskState } from "@/server/task-state/resolve";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { buildMcpSession, type ScaffoldResult } from "../helpers/fixtures";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { must, waitFor } from "../helpers/assert";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
} from "@/server/runtime/protocol";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { actionCredentials } from "../helpers/action-envelope";
import { readTaskStatus } from "../helpers/task-lifecycle";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";

beforeEach(() => {
  process.env.VITEST = "true";
  resetRuntimeConnectionsForTests();
});

interface MockRuntimeState {
  stateSequence: number;
  identities: Map<number, { executionGeneration: number; spawnIncarnationId: string }>;
}
const mockRuntimeState = new WeakMap<WebSocket, MockRuntimeState>();

function wsRawToUtf8(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

/** Connect a mock runtime WS client that auto-acks commands and captures them. */
async function connectMockRuntime(
  port: number,
  runtimeId: string,
  apiKey: string,
): Promise<{ ws: WebSocket; commands: Record<string, string>[] }> {
  const commands: Record<string, string>[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  mockRuntimeState.set(ws, { stateSequence: 0, identities: new Map() });
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => {
      resolve();
    });
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    const text = wsRawToUtf8(raw);
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(text));
    if (parsed.success) {
      const command = parsed.data.command;
      commands.push(command as Record<string, string>);
      ws.send(
        JSON.stringify({
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: parsed.data.commandId,
          accepted: true,
        }),
      );
      if (command.type === "SpawnAgent") {
        const state = mockRuntimeState.get(ws);
        if (!state) throw new Error("mock runtime state missing");
        const agentId = Number(command.agentId);
        state.identities.set(agentId, {
          executionGeneration: command.executionGeneration,
          spawnIncarnationId: command.spawnIncarnationId,
        });
        state.stateSequence += 1;
        ws.send(
          JSON.stringify(
            signalEnvelope({
              type: "AgentSpawned",
              streamEpoch: TEST_STREAM_EPOCH,
              stateSequence: state.stateSequence,
              agentId: command.agentId,
              executionGeneration: command.executionGeneration,
              spawnIncarnationId: command.spawnIncarnationId,
              pid: 10_000 + agentId,
              worktreePath: `/tmp/e2e-${String(agentId)}`,
            }),
          ),
        );
      }
    }
  });
  // Handshake
  ws.send(
    JSON.stringify(
      signalEnvelope({
        connectionId: TEST_CONNECTION_ID,
        type: "Handshake",
        store: { encrypted: false, tokenKid: null },
        runtimeId,
        apiKey,
        version: "test",
        capabilities: [],
        availableAdapters: [
          { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
        ],
      }),
    ),
  );
  return { ws, commands };
}

/** Send a state change signal from the mock runtime. */
function sendStateSignal(
  ws: WebSocket,
  agentId: number,
  newState: string,
  startedDeliveryId?: string,
) {
  const runtime = mockRuntimeState.get(ws);
  if (!runtime) throw new Error("mock runtime state missing");
  const identity = runtime.identities.get(agentId);
  if (!identity) throw new Error(`mock execution identity missing for agent ${String(agentId)}`);
  runtime.stateSequence += 1;
  ws.send(
    JSON.stringify(
      signalEnvelope({
        type: "AgentStateChanged",
        streamEpoch: TEST_STREAM_EPOCH,
        stateSequence: runtime.stateSequence,
        agentId: String(agentId),
        ...identity,
        turnEpoch: 0,
        state: { newState },
        ...(startedDeliveryId !== undefined ? { startedDeliveryId } : {}),
      }),
    ),
  );
}

async function installRuntimeSnapshot(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  ws: WebSocket,
  runtimeId: string,
): Promise<void> {
  await db
    .update(agents)
    .set({ turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
    .where(eq(agents.runtimeId, runtimeId));
  const initialRows = await db.select().from(agents).where(eq(agents.runtimeId, runtimeId));
  for (const agent of initialRows) {
    if (agent.worktreePath.length === 0) {
      await db
        .update(agents)
        .set({ worktreePath: `/tmp/e2e-${String(agent.id)}` })
        .where(eq(agents.id, agent.id));
    }
  }
  const rows = await db.select().from(agents).where(eq(agents.runtimeId, runtimeId));
  const runtime = mockRuntimeState.get(ws);
  if (!runtime) throw new Error("mock runtime state missing");
  for (const agent of rows) {
    runtime.identities.set(agent.id, {
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    });
  }
  ws.send(
    JSON.stringify(
      signalEnvelope(
        activeAgentsSignal(
          rows.map((agent) => ({
            agentId: String(agent.id),
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            turnEpoch: agent.turnEpoch,
            state: agent.state === "dreaming" ? "memory_update" : agent.state,
            pid: agent.pid,
            worktreePath: agent.worktreePath,
          })),
          TEST_CONNECTION_ID,
          { streamEpoch: TEST_STREAM_EPOCH, stateSequenceHighWater: 0 },
        ),
      ),
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 100));
}

/** Build a partial ScaffoldResult for use with buildMcpSession in inline scaffolding. */
function makeScaffoldLike(opts: {
  projectId: string;
  projectSlug: string;
  workflowId: string;
  taskId: string;
  taskNumber?: number;
  coordinatorRoleId: string;
  workerRoleId: string;
  coordAgentId: number;
  workerAgentId?: number;
}): ScaffoldResult {
  return {
    accountId: "",
    userId: "",
    membershipId: "",
    projectId: opts.projectId,
    projectSlug: opts.projectSlug,
    workflowId: opts.workflowId,
    taskId: opts.taskId,
    taskNumber: opts.taskNumber ?? 1,
    taskTitle: "d",
    coordinatorRoleId: opts.coordinatorRoleId,
    workerRoleId: opts.workerRoleId,
    coordinator: { id: opts.coordAgentId, wireName: "coordinator" },
    worker: opts.workerAgentId != null ? { id: opts.workerAgentId, wireName: "worker" } : undefined,
  };
}

function browserCtx(
  db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
  userId: string,
  accountId: string,
) {
  return {
    db,
    session: {
      session: {
        id: "e2e-flow-session",
        userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "e2euser",
        email: "e2e@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

describe("e2e flow: coordinator + 2 workers with blocker delegation", () => {
  it("full lifecycle", async () => {
    const { db, pglite } = await createTestDatabase();
    const { port, close } = await startRuntimeWsTestServer();
    let ws: WebSocket | undefined;

    try {
      // ─── SCAFFOLD ───────────────────────────────────────────────
      const accountId = ulid();
      await seedAccount(db, { id: accountId, slug: "e2e-acct", createdAt: new Date() });
      const userId = ulid();
      await db.insert(users).values({ id: userId, name: "e2euser", email: "e2e@test.local" });
      await db.insert(members).values({
        id: ulid(),
        organizationId: accountId,
        userId,
        role: "admin",
        createdAt: new Date(),
      });

      const projectSlug = "e2e-proj";
      const projectId = ulid();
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
      await seedProjectGitToken(db, {
        accountId,
        projectId: projectId,
        plaintext: "tok",
      });

      const coordRoleId = ulid();
      const workerRoleId = ulid();
      const workerRoleIdB = ulid();
      await db.insert(roles).values([
        {
          id: coordRoleId,
          projectId,
          name: "coordinator",
          description: "Coordinator",
          systemPrompt: "coord prompt",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleId,
          projectId,
          name: "dev",
          description: "Developer",
          systemPrompt: "dev prompt",
          agent: { type: "claude", model: "sonnet" },
        },
        {
          id: workerRoleIdB,
          projectId,
          name: "test",
          description: "Tester",
          systemPrompt: "test prompt",
          agent: { type: "claude", model: "sonnet" },
        },
      ]);

      const workflowId = ulid();
      await db.insert(workflows).values({
        id: workflowId,
        projectId,
        name: "dev-workflow",
        coordinatorRoleId: coordRoleId,
      });
      await db.insert(workflowRoles).values([
        { workflowId, roleId: coordRoleId },
        { workflowId, roleId: workerRoleId },
        { workflowId, roleId: workerRoleIdB },
      ]);

      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId,
      });
      const mockRt = await connectMockRuntime(port, runtimeId, apiKey);
      ws = mockRt.ws;
      const { commands } = mockRt;
      // Wait for handshake to be processed
      await waitFor(
        async () => {
          const [rt] = await db
            .select({ status: runtimes.status })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
            .limit(1);
          return rt?.status === "connected" ? true : null;
        },
        { message: "runtime handshake not processed" },
      );

      // ─── STEP 2: Create task ───────────────────────────────────
      const taskId = ulid();
      await createTaskWithLifecycle(db, {
        task: withTaskExecutionPolicy({
          id: taskId,
          projectId,
          number: 1,
          workflowId,
          slug: "e2e-task",
          title: "E2E test task",
          content: "E2E test task",
          requirePlanApproval: true,
          createdBy: userId,

          deliveryCode: "required",
          resultRequirement: "required",
        }),
        commandId: "test:e2e-flow:create",
        ingress: "browser",

        receipt: { scope: "project", scopeId: projectId },
      });

      // ─── STEP 3: Spawn coordinator ─────────────────────────────
      // Simulate what spawnCoordinator does: insert agent + set task to "planning"
      const [coordAgent] = await db
        .insert(agents)
        .values({
          taskId,
          runtimeId,
          roleId: coordRoleId,
          state: "working",
          agentConfig: { type: "claude", model: "opus" },
          worktreePath: "",
          branchName: "unc/e2e-task",
          wireName: "coordinator",
          instanceIndex: 1,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        })
        .returning();
      const coordId = must(coordAgent, "coord agent").id;
      await seedAgentLifecycleProjection(db, coordId);
      await installLegacyTaskStatusPreset(db, taskId, "planning");

      const taskAfterSpawn = must(
        (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0],
        "task",
      );
      expect(await readTaskStatus(db, taskAfterSpawn.id)).toBe("planning");

      const scaffoldLike = makeScaffoldLike({
        projectId,
        projectSlug,
        workflowId,
        taskId,
        coordinatorRoleId: coordRoleId,
        workerRoleId,
        coordAgentId: coordId,
      });
      const coordSession = buildMcpSession(scaffoldLike, "coordinator", {
        requirePlanApproval: true,
      });

      // ─── STEP 4: Coordinator submits plan (requirePlanApproval) ─
      const planResult = await mcpSubmitPlan(
        db,
        coordSession,
        "Phase 1: worker A does X\nPhase 2: worker B does Y",
      );
      expect(planResult.approval_status).toBe("pending");
      // Coordinator stays working (no longer blocked on plan approval — it can
      // keep discussing the plan with the user while it's under review).
      expect(
        must(
          (await db.select().from(agents).where(eq(agents.id, coordId)).limit(1))[0],
          "coord agent",
        ).state,
      ).toBe("working");

      // ─── STEP 5: User rejects plan ─────────────────────────────
      must(
        (
          await db
            .select()
            .from(plans)
            .where(and(eq(plans.taskId, taskId), eq(plans.approvalStatus, "pending")))
            .limit(1)
        )[0],
        "plan",
      );
      const planCaller = taskOrchestrationRouter.createCaller(browserCtx(db, userId, accountId));
      await planCaller.rejectPlan({
        projectId,
        taskId,
        feedback: "Revise the phases",
        ...(await actionCredentials(db, taskId, "reject_plan")),
      });

      const coordAfterReject = must(
        (await db.select().from(agents).where(eq(agents.id, coordId)).limit(1))[0],
        "coord",
      );
      expect(coordAfterReject.state).toBe("working");
      await flushBackgroundWork();
      const rejectedInput = must(
        (
          await db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                eq(pendingAgentInputs.targetAgentId, coordId),
                eq(pendingAgentInputs.payload, "Plan rejected: Revise the phases"),
              ),
            )
            .limit(1)
        )[0],
        "rejected plan input",
      );
      expect(rejectedInput.dispatchClaimedAt).not.toBeNull();
      expect(rejectedInput.deliveryAttemptId).not.toBeNull();

      // ─── STEP 6: Coordinator resubmits plan ────────────────────
      // First pending plan was already rejected above; resubmit should insert a
      // fresh pending row. If there were any other leftover pending plans, the
      // supersede-on-submit logic in mcpSubmitPlan would flip them to rejected.
      const plan2 = await mcpSubmitPlan(db, coordSession, "Revised plan: ...");
      expect(plan2.approval_status).toBe("pending");
      // Exactly one pending plan should exist for this task.
      const pendingPlansAfterResubmit = await db
        .select()
        .from(plans)
        .where(and(eq(plans.taskId, taskId), eq(plans.approvalStatus, "pending")));
      expect(pendingPlansAfterResubmit).toHaveLength(1);

      // ─── STEP 7: User approves plan ────────────────────────────
      must(pendingPlansAfterResubmit[0], "latest plan");
      await preCreateWorkflowAgents(db, taskId);
      const precreatedAgents = await db
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.taskId, taskId));
      for (const agent of precreatedAgents) await seedAgentLifecycleProjection(db, agent.id);
      await planCaller.approvePlan({
        projectId,
        taskId,
        ...(await actionCredentials(db, taskId, "approve_plan")),
      });
      await installRuntimeSnapshot(db, ws, runtimeId);
      sendStateSignal(ws, coordId, "idle");

      const taskAfterApprove = must(
        (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0],
        "task",
      );
      expect(await readTaskStatus(db, taskAfterApprove.id)).toBe("running");

      // Rejection and approval each own a row. Consume the retained rejection,
      // then Idle releases the absolute-FIFO successor and its correlated turn
      // consumes it. Leaving either in flight would block the later ordinary
      // blocker notification.
      for (const payload of ["Plan rejected: Revise the phases", "Plan approved by user."]) {
        const accepted = await waitFor(
          async () => {
            const pending = await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, coordId));
            return (
              pending.find((row) => row.payload === payload && row.dispatchClaimedAt !== null) ??
              null
            );
          },
          { message: `${payload} not dispatched` },
        );
        expect(accepted.deliveryAttemptId).toEqual(expect.any(String));
        if (!accepted.deliveryAttemptId) throw new Error(`${payload} omitted deliveryAttemptId`);
        sendStateSignal(ws, coordId, "working", accepted.deliveryAttemptId);
        await waitFor(
          async () => {
            const pending = await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.id, accepted.id));
            return pending.length === 0 ? true : null;
          },
          { message: `${payload} not consumed` },
        );
        sendStateSignal(ws, coordId, "idle");
      }

      // ─── STEP 8: Coordinator assigns worker A (activates pre-created worker) ────
      const workerA = must(
        (
          await db
            .select()
            .from(agents)
            .where(and(eq(agents.taskId, taskId), eq(agents.roleId, workerRoleId)))
            .limit(1)
        )[0],
        "pre-created worker A",
      );
      const workerAId = workerA.id;
      const workerABaseline = commands.length;
      await mcpAssign(db, coordSession, { agent_id: workerA.wireName, content: "Do section 1" });
      await flushBackgroundWork();

      // Verify SpawnAgent command sent to runtime (respawn path activates the worker)
      expect(commands.some((c) => c.type === "SpawnAgent" && c.agentId === String(workerAId))).toBe(
        true,
      );

      // The accepted spawn reservation admits input before the first Idle.
      // Working must still name the retained delivery attempt to consume it.
      sendStateSignal(ws, workerAId, "idle");
      const workerAAssignment = await waitFor(
        () =>
          commands
            .slice(workerABaseline)
            .find(
              (command) => command.type === "SendInput" && command.agentId === String(workerAId),
            ) ?? null,
        { message: "worker A assignment not dispatched" },
      );
      expect(workerAAssignment.deliveryAttemptId).toEqual(expect.any(String));
      sendStateSignal(ws, workerAId, "working", workerAAssignment.deliveryAttemptId);
      await waitFor(
        async () => {
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, workerAId));
          return pending.length === 0 ? true : null;
        },
        { message: "worker A assignment not drained" },
      );
      await waitFor(
        async () => {
          const [a] = await db.select().from(agents).where(eq(agents.id, workerAId)).limit(1);
          return a?.state === "working" ? true : null;
        },
        { message: "workerA not working after assignment" },
      );

      // ─── STEP 9: Coordinator assigns worker B ─────────────────
      console.log("[e2e] spawning worker B...");
      const workerB = must(
        (
          await db
            .select()
            .from(agents)
            .where(and(eq(agents.taskId, taskId), eq(agents.roleId, workerRoleIdB)))
            .limit(1)
        )[0],
        "pre-created worker B",
      );
      const workerBId = workerB.id;
      const workerBBaseline = commands.length;
      await mcpAssign(db, coordSession, { agent_id: workerB.wireName, content: "Do section 2" });
      await flushBackgroundWork();
      console.log("[e2e] worker B assigned:", workerB.wireName);
      expect(commands.some((c) => c.type === "SpawnAgent" && c.agentId === String(workerBId))).toBe(
        true,
      );

      sendStateSignal(ws, workerBId, "idle");
      const workerBAssignment = await waitFor(
        () =>
          commands
            .slice(workerBBaseline)
            .find(
              (command) => command.type === "SendInput" && command.agentId === String(workerBId),
            ) ?? null,
        { message: "worker B assignment not dispatched" },
      );
      expect(workerBAssignment.deliveryAttemptId).toEqual(expect.any(String));
      sendStateSignal(ws, workerBId, "working", workerBAssignment.deliveryAttemptId);
      await waitFor(
        async () => {
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, workerBId));
          return pending.length === 0 ? true : null;
        },
        { message: "worker B assignment not drained" },
      );

      // Build sessions for workers
      const workerAScaffold = makeScaffoldLike({
        projectId,
        projectSlug,
        workflowId,
        taskId,
        coordinatorRoleId: coordRoleId,
        workerRoleId,
        coordAgentId: coordId,
        workerAgentId: workerAId,
      });
      const workerASession = buildMcpSession(workerAScaffold, "worker", {
        requirePlanApproval: true,
      });
      const workerBScaffold = makeScaffoldLike({
        projectId,
        projectSlug,
        workflowId,
        taskId,
        coordinatorRoleId: coordRoleId,
        workerRoleId: workerRoleIdB,
        coordAgentId: coordId,
        workerAgentId: workerBId,
      });
      const workerBSession = buildMcpSession(workerBScaffold, "worker", {
        requirePlanApproval: true,
      });

      // ─── STEP 10: Worker B creates 3 todos, completes 2 ───────
      console.log("[e2e] sending B working signal...");
      await waitFor(
        async () => {
          const [a] = await db.select().from(agents).where(eq(agents.id, workerBId)).limit(1);
          return a?.state === "working" ? true : null;
        },
        { message: "workerB not working" },
      );
      console.log("[e2e] creating todos...");

      const todo1 = await mcpCreateTodo(db, workerBSession, { content: "Implement feature X" });
      const todo2 = await mcpCreateTodo(db, workerBSession, { content: "Write tests for X" });
      await mcpCreateTodo(db, workerBSession, { content: "Integrate with module Y" });

      await mcpCompleteTodo(db, workerBSession, { id: todo1.id, resolution: "Implemented" });
      await mcpCompleteTodo(db, workerBSession, { id: todo2.id, resolution: "Tests written" });

      // Self-created progress todos only — start_agent creates its own assignment todos,
      // worker's own assignment from coord is also in the task. Filter to kind='todo' which
      // matches the workerB progress todos created above.
      const selfTodos = await db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, taskId), eq(todos.kind, "todo")));
      expect(selfTodos.filter((t) => t.completed).length).toBe(2);
      expect(selfTodos.filter((t) => !t.completed).length).toBe(1);

      // ─── STEP 11: Worker B raises blocker ──────────────────────
      console.log("[e2e] step 11: raising blocker...");
      const workerBState = async () =>
        must(
          (await db.select().from(agents).where(eq(agents.id, workerBId)).limit(1))[0],
          "workerB agent",
        ).state;
      const stateBeforeBlocker = await workerBState();
      await mcpRaiseBlocker(db, workerBSession, {
        content: "Module Y has a circular dependency. Need coordinator decision.",
      });

      // A blocker is a todo; it does not change its creator's state.
      expect(await workerBState()).toBe(stateBeforeBlocker);

      const blockerTodos = await db
        .select()
        .from(todos)
        .where(and(eq(todos.taskId, taskId), eq(todos.kind, "blocker")));
      const blockerTodo = must(blockerTodos[0], "blocker todo");

      // ─── STEP 11.5: Coordinator goes idle → drains queued messages including blocker ─
      console.log("[e2e] step 11.5: coordinator goes idle to receive blocker...");
      // Each idle signal drains one pending input. Keep sending idle until
      // the blocker message is delivered (it may be behind worker notifications).
      const blockerDelivered = await waitFor(
        () => {
          if (!ws) throw new Error("ws not initialized");
          sendStateSignal(ws, coordId, "idle");
          const found = commands.filter(
            (c) =>
              c.type === "SendInput" &&
              c.agentId === String(coordId) &&
              typeof c.text === "string" &&
              c.text.includes(`[blocker #${String(blockerTodo.seq)}] from `),
          );
          return found.length >= 1 ? found : null;
        },
        { message: "blocker not delivered to coordinator" },
      );
      expect(blockerDelivered.length).toBeGreaterThanOrEqual(1);
      console.log("[e2e] step 11.5: coordinator received blocker message");

      // ─── STEP 12: Coordinator processes blocker, creates delegated todo on A ──
      console.log("[e2e] step 12: coordinator working on blocker...");
      const blockerCommand = must(blockerDelivered.at(-1), "blocker delivery");
      expect(blockerCommand.deliveryAttemptId).toEqual(expect.any(String));
      sendStateSignal(ws, coordId, "working", blockerCommand.deliveryAttemptId);
      await waitFor(
        async () => {
          const [a] = await db.select().from(agents).where(eq(agents.id, coordId)).limit(1);
          return a?.state === "working" ? true : null;
        },
        { message: "coordinator not working" },
      );

      const delegated = await mcpAssign(db, coordSession, {
        agent_id: workerA.wireName,
        content:
          "Break circular dependency in module Y. Break the circular dependency in module Y.",
        parent_id: blockerTodo.seq,
      });

      const delegatedTodo = must(
        (await db.select().from(todos).where(eq(todos.id, delegated.todoId)).limit(1))[0],
        "delegated",
      );
      expect(delegatedTodo.parentTodoId).toBe(blockerTodo.id);
      expect(delegatedTodo.targetAgentId).toBe(workerAId);
      expect(delegatedTodo.kind).toBe("assignment");

      await flushBackgroundWork();

      // Worker A is working, but the outbox dispatches immediately and keeps
      // the accepted row until the correlated turn starts.
      const pendingForA = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, workerAId));
      expect(pendingForA.length).toBeGreaterThanOrEqual(1);
      expect(pendingForA.some((row) => row.dispatchClaimedAt !== null)).toBe(true);

      // ─── STEP 13: Worker A starts the correlated assignment turn ─
      const inputsForA = commands.filter(
        (c) => c.type === "SendInput" && c.agentId === String(workerAId),
      );
      const delegatedInput = must(
        inputsForA.find((command) => String(command.text).includes("Break circular dependency")),
        "delegated input",
      );
      expect(delegatedInput.deliveryAttemptId).toEqual(expect.any(String));
      sendStateSignal(ws, workerAId, "working", delegatedInput.deliveryAttemptId);
      await waitFor(
        async () => {
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, workerAId));
          return pending.length === 0 ? true : null;
        },
        { message: "pending inputs not drained for workerA" },
      );

      expect(inputsForA.length).toBeGreaterThanOrEqual(1);

      // ─── STEP 14: Worker A completes delegated todo ────────────
      console.log("[e2e] step 14: A working on fix...");
      await waitFor(
        async () => {
          const [a] = await db.select().from(agents).where(eq(agents.id, workerAId)).limit(1);
          return a?.state === "working" ? true : null;
        },
        { message: "workerA not working" },
      );

      await mcpFinishAssignment(db, workerASession, {
        id: delegated.id,
        outcome: "Extracted shared types into common/types.ts",
        commit_sha: "abc123",
      });

      expect(
        must(
          (await db.select().from(todos).where(eq(todos.id, delegated.todoId)).limit(1))[0],
          "delegated todo",
        ).completed,
      ).toBe(true);

      // Coordinator is working, so the cascade notification is delivered into
      // the runtime queue and retained as an in-flight outbox row.
      const pendingForCoord = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, coordId));
      const resolveHint = `(use \`todos resolve ${String(blockerTodo.seq)} --content TEXT\`)`;
      const delegateNotif = must(
        pendingForCoord.find(
          (p) => p.kind === "blocker_cascade_ready" && p.payload.includes(resolveHint),
        ),
        "cascade notification",
      );
      expect(delegateNotif.payload).toContain(`#${String(blockerTodo.seq)}`);

      // ─── STEP 14.5: Coordinator starts the correlated cascade turn ─
      // The blocker and cascade notices carry the same resolve command.
      const cascadePrefix = `[assignment #${String(delegatedTodo.seq)} finished]`;
      const delegateDelivered = await waitFor(
        () => {
          const found = commands.filter(
            (c) =>
              c.type === "SendInput" &&
              c.agentId === String(coordId) &&
              typeof c.text === "string" &&
              c.text.includes(cascadePrefix) &&
              c.text.includes(resolveHint),
          );
          return found.length >= 1 ? found : null;
        },
        { message: "cascade notification not delivered to coordinator" },
      );
      expect(delegateDelivered.length).toBeGreaterThanOrEqual(1);
      expect(String(must(delegateDelivered[0], "first cascade delivery").text)).toContain(
        `#${String(blockerTodo.seq)}`,
      );
      const cascadeCommand = must(delegateDelivered.at(-1), "cascade delivery");
      expect(cascadeCommand.deliveryAttemptId).toEqual(expect.any(String));
      expect(cascadeCommand.deliveryAttemptId).not.toBe(blockerCommand.deliveryAttemptId);
      sendStateSignal(ws, coordId, "working", cascadeCommand.deliveryAttemptId);

      // Coordinator pending queue should be empty
      await waitFor(
        async () => {
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, coordId));
          return pending.length === 0 ? true : null;
        },
        { message: "coordinator pending queue not drained" },
      );

      // ─── STEP 15: Coordinator processes notification, completes blocker todo ─
      console.log("[e2e] step 15: coordinator resolving blocker...");
      await waitFor(
        async () => {
          const [a] = await db.select().from(agents).where(eq(agents.id, coordId)).limit(1);
          return a?.state === "working" ? true : null;
        },
        { message: "coordinator not working" },
      );

      // Worker B ends its turn while its blocker is still open.
      sendStateSignal(ws, workerBId, "idle");
      await waitFor(
        async () => {
          const [b] = await db.select().from(agents).where(eq(agents.id, workerBId)).limit(1);
          return b?.state === "idle" ? true : null;
        },
        { message: "worker B not idle" },
      );

      await mcpResolveBlocker(db, coordSession, {
        id: blockerTodo.seq,
        resolution: "Circular dependency resolved",
        commit_sha: "def456",
      });

      // Resolving completes the todo and delivers to the idle worker; its
      // state stays idle until the resolution starts a turn.
      expect(
        must(
          (await db.select().from(agents).where(eq(agents.id, workerBId)).limit(1))[0],
          "workerB agent",
        ).state,
      ).toBe("idle");

      // Blocker todo should be completed with resolution
      const blockerAfter = must(
        (await db.select().from(todos).where(eq(todos.id, blockerTodo.id)).limit(1))[0],
        "blocker todo after resolve",
      );
      expect(blockerAfter.completed).toBe(true);
      expect(blockerAfter.resolution).toBe("Circular dependency resolved");

      const resolutionCommand = await waitFor(
        () =>
          commands.find(
            (command) =>
              command.type === "SendInput" &&
              command.agentId === String(workerBId) &&
              String(command.text).includes("Circular dependency resolved"),
          ) ?? null,
        { message: "blocker resolution not delivered to worker B" },
      );
      expect(resolutionCommand.deliveryAttemptId).toEqual(expect.any(String));
      const resolutionAttemptId = resolutionCommand.deliveryAttemptId;
      if (!resolutionAttemptId) throw new Error("blocker resolution omitted deliveryAttemptId");
      sendStateSignal(ws, workerBId, "working", resolutionAttemptId);
      await waitFor(
        async () => {
          const pending = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.deliveryAttemptId, resolutionAttemptId));
          return pending.length === 0 ? true : null;
        },
        { message: "blocker resolution not consumed by worker B" },
      );

      // ─── STEP 16: Force-close remaining todos so quiescence can run ──────────────
      // Quiescence requires no incomplete todos (worker-idle-nudge path would
      // otherwise nudge a worker with open todos back to work). The test uses
      // direct DB updates since the kind-specific completion tools have sender/
      // target role constraints that this test setup doesn't exercise.
      await db
        .update(todos)
        .set({ completed: true, completedAt: new Date(), resolution: "Resolved during cleanup" })
        .where(and(eq(todos.taskId, taskId), eq(todos.completed, false)));

      // ─── STEP 17: All agents idle → auto-review ────────────────
      for (const agentId of [workerAId, workerBId, coordId]) {
        await waitFor(
          async () => {
            if (!ws) throw new Error("ws not initialized");
            sendStateSignal(ws, agentId, "idle");
            const [agent] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
            const pending = await db
              .select({ id: pendingAgentInputs.id })
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, agentId));
            return agent?.state === "idle" && pending.length === 0 ? true : null;
          },
          { message: `agent ${String(agentId)} did not become idle` },
        );
      }

      const submitted = await seedSubmittedResult(db, taskId, "End-to-end task output");
      await handleTaskQuiescence(db, taskId);

      const taskFinal = must(
        (await db.select().from(tasks).where(eq(tasks.id, taskId)).limit(1))[0],
        "task",
      );
      expect(await readTaskStatus(db, taskFinal.id)).toBe("review");
      expect(await resolveTaskState(db, taskId)).toMatchObject({
        deliverableReviewOwner: { kind: "result_attempt", id: submitted.attemptId },
      });
    } finally {
      ws?.close();
      await close();
      await destroyTestDatabase(pglite);
    }
  }, 60_000);
});
