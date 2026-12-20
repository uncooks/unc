import { attachFixtureRepository } from "../helpers/fixtures";
import { EmittedSystemInputs, insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { withSchedulerAdmission } from "@/server/scheduler/admission";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { RuntimeReplicaRouter } from "@/server/replica/runtime";
import { ReplicaTransport } from "@/server/replica/transport";
import { installRuntimeReplicaPort, runtimeReplicaPort } from "@/server/replica/runtime-port";
import { replicaTestNetwork } from "../helpers/replica";
import { seedAccount, seedProjectGitToken } from "../helpers/secrets";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DrizzleQueryError, eq } from "drizzle-orm";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { ulid } from "ulid";
import {
  agents,
  appRelations,
  events,
  members,
  pendingAgentInputs,
  pendingInputCancellations,
  projects,
  roles,
  runtimes,
  schedulerWakeups,
  taskEffects,
  taskAgentResumeOwners,
  taskStates,
  tasks,
  validations,
  validationRounds,
  todos,
  users,
  workflowRoles,
  workflows,
} from "@/server/db/schema";
import {
  classifyPendingInputDispatchError,
  deliverOrQueueToAgent,
  dispatchPendingInputsForAgent,
  ensurePendingInputsDrainable,
  PENDING_INPUT_FLUSH_MAX_EXAMINED,
  rearmPendingInputClaimsForAgent,
  pendingInputDrainFollowup,
  type PendingInputDrainProgress,
} from "@/server/engine/delivery";
import {
  consumeDeliveredInput,
  terminallyRemovePendingInput,
} from "@/server/engine/pending-input-outbox";
import {
  CommandAckLostError,
  CommandAckTimeoutError,
  CommandNotDispatchedError,
} from "@/server/runtime/connection";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { SessionSupersededError, sessionAuthority } from "@/server/runtime/session-authority";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { hashApiKey } from "@/server/runtime/api-key-hash";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
  type ControlPlaneToRuntimeMessage,
} from "@/server/runtime/protocol";
import WebSocket from "../helpers/runtime-test-websocket";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { signalEnvelope } from "../helpers/runtime-signal";
import { waitFor } from "../helpers/assert";
import { flushBackgroundWork } from "@/server/engine/background";
import { scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";
import { createValidatorTopology, preparedValidatorFor } from "../helpers/fixtures";
import { createTestRuntime, seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { installExactCurrentPlanSnapshot } from "@/server/task-state/plan-cycle";
import { requestPlanValidationLifecycle } from "@/server/engine/plan-validation";
import { requestResultValidationLifecycle } from "@/server/engine/result-validation-lifecycle";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { LOCK_TIMEOUT_POLICY_ATTEMPTS, useFakeContentionClock } from "../helpers/contention-clock";
import { contentionRetryClock } from "@/server/db/retry";
import { decisionRuntimeInputReady } from "@/server/integrations/routing/decision-runtime-order";

let currentAuthority: ReturnType<typeof sessionAuthority> | null = null;

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  authorityForRuntime: vi.fn(() => currentAuthority),
  isRuntimeConnected: vi.fn(() => true),
}));

vi.mock("@/server/integrations/routing/decision-runtime-order", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/server/integrations/routing/decision-runtime-order")>();
  return { ...actual, decisionRuntimeInputReady: vi.fn(actual.decisionRuntimeInputReady) };
});

vi.mock("@/server/runtime/commands", async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  const actual = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

beforeEach(() => {
  currentAuthority = null;
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

async function seed(db: TestDb) {
  const accountId = ulid();
  const userId = ulid();
  const runtimeId = ulid();
  const projectId = ulid();
  const roleId = ulid();
  const workflowId = ulid();
  const taskId = ulid();
  await seedAccount(db, { id: accountId, slug: `dispatch-${accountId}`, createdAt: new Date() });
  await db.insert(users).values({ id: userId, name: "U", email: `${userId}@test.local` });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId,
    role: "admin",
    createdAt: new Date(),
  });
  await db.insert(runtimes).values({
    id: runtimeId,
    accountId,
    name: "runtime",
    apiKeyHash: "hash",
    status: "connected",
    activeConnectionId: "connection-1",
    activeConnectionSeq: 1,
    connectionLeaseAt: new Date(),
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
  });
  await seedRuntimeAuthorityGates(db);
  await db.insert(projects).values({
    id: projectId,
    slug: `project-${projectId}`,
    accountId,
  });
  await attachFixtureRepository(
    db,
    { accountId: accountId, projectId: projectId },
    { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "123" },
  );
  await seedProjectGitToken(db, { accountId, projectId: projectId, plaintext: "token" });
  await db.insert(roles).values({
    id: roleId,
    projectId,
    name: "Worker",
    description: "Worker",
    systemPrompt: "work",
    agent: { type: "claude", model: "opus" },
  });
  await db.insert(workflows).values({
    id: workflowId,
    projectId,
    name: "Workflow",
    coordinatorRoleId: roleId,
  });
  await db.insert(workflowRoles).values({ workflowId, roleId });
  await createTaskWithLifecycle(db, {
    commandId: `baseline:${taskId}`,
    ingress: "browser",
    receipt: { scope: "project", scopeId: projectId },
    task: withTaskExecutionPolicy({
      id: taskId,
      projectId,
      number: 1,
      workflowId,
      slug: "dispatch-task",
      title: "Dispatch",
      content: "Dispatch",
      deliveryCode: "not_required",
      resultRequirement: "optional",
      createdBy: userId,
    }),
  });
  const incarnation = "00000000-0000-4000-8000-000000000111";
  const [agent] = await db
    .insert(agents)
    .values({
      taskId,
      runtimeId,
      roleId,
      state: "working",
      pid: 42,
      agentConfig: { type: "claude", model: "opus" },
      worktreePath: "/worktree",
      branchName: "branch",
      wireName: "worker",
      instanceIndex: 1,
      turnIncarnationId: incarnation,
    })
    .returning();
  if (!agent) throw new Error("agent insert failed");
  currentAuthority = sessionAuthority(runtimeId, "connection-1", 1);
  return { taskId, runtimeId, projectId, workflowId, userId, agent, incarnation };
}

async function insertInput(
  db: TestDb,
  input: {
    id: string;
    taskId: string;
    agentId: number;
    payload: string;
    kind?: "review_notice" | "assignment" | "blocker" | "blocker_resolved";
    createdAt?: Date;
    interruptAfterInput?: boolean;
  },
) {
  await db.insert(pendingAgentInputs).values({
    id: input.id,
    taskId: input.taskId,
    targetAgentId: input.agentId,
    payload: input.payload,
    kind: input.kind ?? "review_notice",
    createdAt: input.createdAt ?? new Date(),
    interruptAfterInput: input.interruptAfterInput ?? false,
  });
}

async function withInputTransport(
  db: TestDb,
  runtimeId: string,
  acknowledge: boolean,
  run: (received: ControlPlaneToRuntimeMessage[]) => Promise<void>,
) {
  const connection = await vi.importActual<typeof import("@/server/runtime/connection")>(
    "@/server/runtime/connection",
  );
  const commands = await vi.importActual<typeof import("@/server/runtime/commands")>(
    "@/server/runtime/commands",
  );
  connection.resetRuntimeConnectionsForTests();
  currentAuthority = null;
  const apiKey = `rt_${ulid()}`;
  await db
    .update(runtimes)
    .set({
      apiKeyHash: hashApiKey(apiKey),
      status: "disconnected",
      activeConnectionId: null,
      connectionLeaseAt: null,
    })
    .where(eq(runtimes.id, runtimeId));
  const server = await startRuntimeWsTestServer({
    afterAdmissionProof: () => {
      currentAuthority = connection.authorityForRuntime(runtimeId);
      return Promise.resolve();
    },
  });
  const ws = new WebSocket(`ws://127.0.0.1:${String(server.port)}/ws/runtime`);
  const received: ControlPlaneToRuntimeMessage[] = [];
  const sends: ReturnType<typeof commands.sendRuntimeCommand>[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    ws.on("message", (raw) => {
      const parsed = controlPlaneToRuntimeMessageSchema.safeParse(
        JSON.parse(
          Array.isArray(raw)
            ? Buffer.concat(raw).toString("utf8")
            : raw instanceof ArrayBuffer
              ? Buffer.from(raw).toString("utf8")
              : raw.toString("utf8"),
        ),
      );
      if (!parsed.success) return;
      received.push(parsed.data);
      if (acknowledge)
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: parsed.data.commandId,
            accepted: true,
          }),
        );
      else if (parsed.data.command.type === "SendInput") {
        // Lose the ACK only after the peer has actually received the frame.
        ws.terminate();
      }
    });
    ws.send(
      JSON.stringify(
        signalEnvelope({
          type: "Handshake",
          store: { encrypted: false, tokenKid: null },
          runtimeId,
          apiKey,
          connectionId: crypto.randomUUID(),
          version: "input-fence-test",
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] },
          ],
          capabilities: [],
        }),
      ),
    );
    await ws.waitForAdmission();
    vi.mocked(sendRuntimeCommand).mockImplementation((...args) => {
      args[2] = 5_000;
      const sent = commands.sendRuntimeCommand(...args);
      sends.push(sent);
      void sent.catch(() => undefined);
      return sent;
    });
    await run(received);
    if (!acknowledge) {
      await waitFor(() => received.some((frame) => frame.command.type === "SendInput"), {
        message: "input reached the peer before ACK loss",
      });
      expect(sends).toHaveLength(1);
      await expect(sends[0]).rejects.toBeInstanceOf(CommandAckLostError);
    }
  } finally {
    ws.terminate();
    await server.close();
    await server.idle();
    await Promise.allSettled(sends);
    connection.resetRuntimeConnectionsForTests();
  }
}

async function blockInputExecution(
  db: TestDb,
  f: Awaited<ReturnType<typeof seed>>,
  mode: "paused" | "admitted" | "launching",
) {
  if (mode === "paused") {
    await db
      .update(taskStates)
      .set({ pausedAt: new Date(), pausedBy: f.userId })
      .where(eq(taskStates.taskId, f.taskId));
    return;
  }
  await db.insert(taskAgentResumeOwners).values({
    id: ulid(),
    agentId: f.agent.id,
    taskId: f.taskId,
    runtimeId: f.runtimeId,
    mode: "continue",
    state: mode,
    predecessorExecutionGeneration: f.agent.executionGeneration,
    predecessorSpawnIncarnationId: f.incarnation,
    demandOrderId: ulid(),
    continueNotificationId: ulid(),
    admittedAt: new Date(),
    admittedCommandId: ulid(),
    ...(mode === "launching"
      ? {
          successorExecutionGeneration: f.agent.executionGeneration + 1,
          successorSpawnIncarnationId: ulid(),
          launchEffectId: ulid(),
        }
      : {}),
  });
}

function statementTimeout() {
  return new DrizzleQueryError(
    "select id from tasks for no key update",
    [],
    Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }),
  );
}

function dispatchDeadlock() {
  return new DrizzleQueryError(
    "select id from tasks for no key update",
    [],
    Object.assign(new Error("deadlock detected"), { code: "40P01" }),
  );
}

describe("pending input dispatch", () => {
  it("persists an owned Continue only for the exact proved launching owner without bypassing dispatch readiness", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await seed(db);
      await blockInputExecution(db, f, "launching");
      const [owner] = await db.select().from(taskAgentResumeOwners);
      if (!owner) throw new Error("Missing resume owner");
      const insert = (ownerId?: string, notificationId = owner.continueNotificationId) =>
        db.transaction((tx) =>
          insertPendingAgentInput(
            tx,
            {
              id: ulid(),
              taskId: f.taskId,
              targetAgentId: f.agent.id,
              payload: "Continue.",
              kind: "resume_continue_nudge",
              notificationId,
            },
            { emit: { kind: "resume_continue_nudge" } },
            { taskResumeOwnerId: ownerId },
          ),
        );
      expect((await insert()).row).toBeUndefined();
      await expect(insert(owner.id)).rejects.toThrow("continuation owner changed");
      await db
        .update(taskAgentResumeOwners)
        .set({ stopProvenAt: new Date(), stopProofId: ulid() })
        .where(eq(taskAgentResumeOwners.id, owner.id));
      await expect(insert("unrelated-owner")).rejects.toThrow("continuation owner changed");
      await expect(insert(owner.id, "unrelated-notification")).rejects.toThrow(
        "continuation owner changed",
      );
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect((await insert(owner.id)).row).toMatchObject({
        notificationId: owner.continueNotificationId,
        kind: "resume_continue_nudge",
      });
      expect(await dispatchPendingInputsForAgent(db, f.agent.id)).toBe("queue");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["paused", "admitted", "launching"] as const)(
    "stores input while %s without claiming or starting its recipient",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seed(db);
        await blockInputExecution(db, f, mode);
        await db
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, f.agent.id));
        const result = await deliverOrQueueToAgent(db, {
          taskId: f.taskId,
          targetAgentId: f.agent.id,
          payload: "chat retained during pause",
          kind: "review_notice",
          interruptAfterInput: false,
        });
        expect(result.outcome).toBe("queued");
        expect(await ensurePendingInputsDrainable(db, f.agent.id)).toBe("queue");
        const [input] = await db.select().from(pendingAgentInputs);
        expect(input).toMatchObject({
          payload: "chat retained during pause",
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        });
        expect(await db.select().from(taskEffects)).toEqual([]);
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["paused", "admitted", "launching"] as const)(
    "releases a claim without a frame when %s commits before the final input fence",
    async (mode) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seed(db);
        await insertInput(db, {
          id: ulid(),
          taskId: f.taskId,
          agentId: f.agent.id,
          payload: "retained",
        });
        const framed = vi.fn();
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await args[5]?.();
          expect((await db.select().from(pendingAgentInputs))[0]?.deliveryAttemptId).not.toBeNull();
          await blockInputExecution(db, f, mode);
          await args[6]?.(framed);
          throw new Error("paused final fence must refuse");
        });
        expect(await dispatchPendingInputsForAgent(db, f.agent.id)).toBe("queue");
        expect(framed).not.toHaveBeenCalled();
        expect((await db.select().from(pendingAgentInputs))[0]).toMatchObject({
          payload: "retained",
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        });
        expect((await db.select().from(agents))[0]?.restartAttempts).toBe(0);
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each([
    { mode: "paused", beforeMark: true },
    { mode: "paused", beforeMark: false },
    { mode: "admitted", beforeMark: true },
    { mode: "admitted", beforeMark: false },
    { mode: "launching", beforeMark: true },
    { mode: "launching", beforeMark: false },
  ] as const)(
    "defers durable input without charging when $mode, beforeMark=$beforeMark",
    async ({ mode, beforeMark }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await seed(db);
        const id = ulid();
        const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
        if (!state) throw new Error("state absent");
        await db.insert(taskEffects).values({
          id,
          taskId: f.taskId,
          originCycle: state.cycle,
          originKey: `pause_input:${id}`,
          effectKind: "runtime_input",
          target: String(f.agent.id),
          agentId: String(f.agent.id),
          runtimeId: f.runtimeId,
          executionGeneration: f.agent.executionGeneration,
          spawnIncarnationId: f.incarnation,
          turnEpoch: f.agent.turnEpoch,
          payload: { input: "owed durable input" },
        });
        const pause = () => blockInputExecution(db, f, mode);
        if (beforeMark) await pause();
        const framed = vi.fn();
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await runSendBoundary(args, framed);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: "test",
            accepted: true,
          };
        });
        const result = await runEffectSweep(db, {
          effectIds: [id],
          localSessions: [
            { runtimeId: f.runtimeId, connectionId: "connection-1", activeConnectionSeq: 1 },
          ],
          ...(beforeMark
            ? {}
            : {
                afterRuntimeDispatchMarked: async () => {
                  await pause();
                },
              }),
        });
        expect(result).toMatchObject({ claimed: 1, failed: 0, completed: 0 });
        expect(framed).not.toHaveBeenCalled();
        const [effect] = await db.select().from(taskEffects).where(eq(taskEffects.id, id));
        expect(effect).toMatchObject({
          state: "pending",
          dispatchedAt: null,
          retryAttempts: 0,
          payload: { input: "owed durable input" },
        });
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("drains an unknown stored kind using the original payload", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent, incarnation } = await seed(db);
      await insertInput(db, {
        id: "unknown-stored-kind",
        taskId,
        agentId: agent.id,
        payload: "Original persisted payload, not reconstructed prose.",
      });
      await db
        .update(pendingAgentInputs)
        .set({ kind: "unknown_persisted_input" as never })
        .where(eq(pendingAgentInputs.id, "unknown-stored-kind"));
      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({
        type: "SendInput",
        text: "Original persisted payload, not reconstructed prose.",
        expectedSpawnIncarnationId: incarnation,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("checks an empty inbox without entering the locked delivery path", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { agent } = await seed(db);
      const observed = observeTestDatabase(pglite);
      await expect(dispatchPendingInputsForAgent(observed.db, agent.id)).resolves.toBe("empty");
      expect(observed.queries).toHaveLength(1);
      expect(observed.queries[0]?.sql).toContain('"pending_agent_inputs"');
      expect(observed.queries[0]?.sql).not.toMatch(/for update|for share|begin/i);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the exact-turn delivery checks when the inbox is nonempty", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent, incarnation } = await seed(db);
      await insertInput(db, {
        id: "fast-path-nonempty",
        taskId,
        agentId: agent.id,
        payload: "queued",
      });
      const observed = observeTestDatabase(pglite);
      await expect(dispatchPendingInputsForAgent(observed.db, agent.id)).resolves.toBe("sent");
      expect(observed.queries[0]?.sql).toContain('"pending_agent_inputs"');
      expect(observed.queries.some(({ sql }) => /for update/i.test(sql))).toBe(true);
      expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({
        type: "SendInput",
        text: "queued",
        expectedSpawnIncarnationId: incarnation,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("queues input before interrupting the exact working turn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, runtimeId, agent, incarnation } = await seed(db);
      await insertInput(db, {
        id: "interrupt-after-input",
        taskId,
        agentId: agent.id,
        payload: "urgent input",
        interruptAfterInput: true,
      });

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      // The interrupt follows the input's ACK, which settles outside the pass.
      await flushBackgroundWork();
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[1].type)).toEqual([
        "SendInput",
      ]);
      const [armed] = await db.select().from(taskEffects);
      expect(armed).toMatchObject({ effectKind: "input_interrupt", state: "pending" });
      if (!armed) throw new Error("input interrupt was not armed");
      await runEffectSweep(db, {
        effectIds: [armed.id],
        lane: "runtime",
        runtimeId,
        localSessions: [
          {
            runtimeId,
            connectionId: "connection-1",
            activeConnectionSeq: 1,
          },
        ],
      });

      expect(vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[1])).toEqual([
        expect.objectContaining({
          type: "SendInput",
          text: "urgent input",
          expectedSpawnIncarnationId: incarnation,
        }),
        expect.objectContaining({
          type: "InterruptAgent",
          agentId: String(agent.id),
          expectedExecutionGeneration: agent.executionGeneration,
          expectedSpawnIncarnationId: incarnation,
          expectedTurnEpoch: agent.turnEpoch,
        }),
      ]);
      expect(
        await db
          .select({ kind: taskEffects.effectKind, state: taskEffects.state })
          .from(taskEffects),
      ).toEqual([{ kind: "input_interrupt", state: "succeeded" }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("hands a non-owning replica's input to the socket owner: no claim, no relay, dispatch demand", async () => {
    const { db, pglite } = await createTestDatabase();
    const { taskId, runtimeId, agent } = await seed(db);
    await db.delete(schedulerWakeups);
    for (const [index, id] of ["handed-first", "handed-second"].entries())
      await insertInput(db, {
        id,
        taskId,
        agentId: agent.id,
        payload: id,
        createdAt: new Date(1_000 + index),
      });
    const network = replicaTestNetwork();
    const a = new ReplicaTransport(network.endpoint().io);
    const b = new ReplicaTransport(network.endpoint().io);
    const relayed: string[] = [];
    const routerA = new RuntimeReplicaRouter(db, a, {
      sessions: () => [],
      validate: () => Promise.resolve(false),
      send: () => Promise.reject(new Error("Caller has no socket")),
    });
    const routerB = new RuntimeReplicaRouter(db, b, {
      sessions: () => [
        {
          runtimeId,
          connectionId: "connection-1",
          activeConnectionSeq: 1,
          capabilities: [],
          ready: true,
        },
      ],
      validate: () => Promise.resolve(true),
      send(request) {
        relayed.push(request.message.command.type);
        return Promise.reject(new Error("pending input is never relayed"));
      },
    });
    await a.start();
    await b.start();
    await routerA.start();
    await routerB.start();
    const previous = runtimeReplicaPort();
    try {
      await vi.waitFor(() => {
        expect(routerA.remote(runtimeId)?.connectionId).toBe("connection-1");
      });
      installRuntimeReplicaPort(routerA);
      // The origin returns at once: the rows stay unclaimed for the owner's pass.
      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("queue");
      expect(relayed).toEqual([]);
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        (await db.select().from(pendingAgentInputs)).map((row) => row.dispatchClaimedAt),
      ).toEqual([null, null]);
      expect((await db.select().from(schedulerWakeups)).map((wakeup) => wakeup.runtimeId)).toEqual([
        runtimeId,
      ]);

      // The socket owner's pass claims and frames both, in FIFO order.
      installRuntimeReplicaPort(previous);
      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map((call) => call[1])
          .filter((command) => command.type === "SendInput")
          .map((command) => command.text),
      ).toEqual(["handed-first", "handed-second"]);
    } finally {
      installRuntimeReplicaPort(previous);
      await routerA.close();
      await routerB.close();
      await a.close();
      await b.close();
      await destroyTestDatabase(pglite);
    }
  });

  it("claims and sends the FIFO prefix in order", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      for (const [index, payload] of ["first", "second", "third"].entries()) {
        await insertInput(db, {
          id: `input-${String(index)}`,
          taskId,
          agentId: agent.id,
          payload,
          createdAt: new Date(1_000 + index),
        });
      }

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");

      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map((call) => call[1])
          .filter((command) => command.type === "SendInput")
          .map((command) => command.text),
      ).toEqual(["first", "second", "third"]);
      const rows = await db
        .select()
        .from(pendingAgentInputs)
        .orderBy(pendingAgentInputs.createdAt, pendingAgentInputs.id);
      expect(rows).toHaveLength(3);
      expect(rows.every((row) => row.dispatchClaimedAt !== null)).toBe(true);
      expect(rows.every((row) => row.deliveryAttemptId !== null)).toBe(true);

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("empty");
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map((call) => call[1])
          .filter((command) => command.type === "SendInput"),
      ).toHaveLength(3);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("uses id as the FIFO tie-breaker for equal creation times", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      const createdAt = new Date(1_000);
      for (const [id, payload] of [
        ["input-c", "third"],
        ["input-a", "first"],
        ["input-b", "second"],
      ] as const) {
        await insertInput(db, { id, taskId, agentId: agent.id, payload, createdAt });
      }

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");

      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map((call) => call[1])
          .filter((command) => command.type === "SendInput")
          .map((command) => command.text),
      ).toEqual(["first", "second", "third"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("consumes an unavailable notice without blocking the row claimed behind it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent, incarnation } = await seed(db);
      const unavailableAttemptId = "00000000-0000-4000-8000-000000000450";
      await db.insert(pendingAgentInputs).values([
        {
          id: "validation:01M2Q4JCS7VYJKPVTR6S3M1VRP:unavailable",
          taskId,
          targetAgentId: agent.id,
          payload: "validator unavailable",
          kind: "review_notice",
          notificationId: "validation:01M2Q4JCS7VYJKPVTR6S3M1VRP:unavailable",
          dispatchClaimedAt: new Date(900),
          deliveryAttemptId: unavailableAttemptId,
          sentSpawnIncarnationId: incarnation,
          createdAt: new Date(1_000),
        },
        {
          id: "later-user-message",
          taskId,
          targetAgentId: agent.id,
          payload: "later user message",
          kind: "review_notice",
          createdAt: new Date(2_000),
        },
      ]);

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      const claimed = await db
        .select()
        .from(pendingAgentInputs)
        .orderBy(pendingAgentInputs.createdAt);
      expect(claimed.map((row) => row.deliveryAttemptId !== null)).toEqual([true, true]);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.map((call) => call[1])
          .filter((command) => command.type === "SendInput")
          .map((command) => command.text),
      ).toEqual(["later user message"]);

      const unavailable = claimed[0];
      if (!unavailable?.deliveryAttemptId) throw new Error("unavailable notice was not claimed");
      expect(unavailable.deliveryAttemptId).toBe(unavailableAttemptId);
      await expect(
        consumeDeliveredInput(db, {
          agentId: agent.id,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: incarnation,
          deliveryAttemptId: unavailable.deliveryAttemptId,
        }),
      ).resolves.toBe(true);
      const remaining = await db.select().from(pendingAgentInputs);
      expect(remaining.map((row) => row.id)).toEqual(["later-user-message"]);
      expect(remaining[0]?.dispatchClaimedAt).toBeInstanceOf(Date);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stops the claimed prefix at sixteen rows and four MiB", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      const payload = "p".repeat(256 * 1024);
      for (let index = 0; index < 17; index += 1) {
        await insertInput(db, {
          id: `bytes-${String(index).padStart(2, "0")}`,
          taskId,
          agentId: agent.id,
          payload,
          createdAt: new Date(1_000 + index),
        });
      }

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");

      const sent = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map((call) => call[1])
        .filter((command) => command.type === "SendInput");
      expect(sent).toHaveLength(16);
      expect(sent.reduce((bytes, command) => bytes + Buffer.byteLength(command.text), 0)).toBe(
        4 * 1024 * 1024,
      );
      const [tail] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, "bytes-16"));
      expect(tail?.dispatchClaimedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears a negative ACK claim and retries without closing the task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, {
        id: "negative-ack",
        taskId,
        agentId: agent.id,
        payload: "retry me",
      });
      vi.mocked(sendRuntimeCommand)
        .mockImplementationOnce(async (...args) => {
          await runSendBoundary(args);
          throw new CommandAckRejectedError(String(args[4]), "spawn staging queue is full");
        })
        .mockImplementationOnce(acceptRuntimeCommand);

      // The pass resolves at the frame write; the refused ACK clears the claim
      // and requests one more pass outside the lane.
      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      await flushBackgroundWork();

      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(2);
      const [row] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, "negative-ack"));
      expect(row?.deliveryAttemptId).not.toBeNull();
      const [state] = await db
        .select({ phase: taskStates.phase, outcome: taskStates.outcome })
        .from(taskStates)
        .where(eq(taskStates.taskId, taskId));
      expect(state).toMatchObject({ phase: "setup", outcome: null });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("re-arms only claims from a replaced incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent, incarnation } = await seed(db);
      const claimedAt = new Date();
      await db.insert(pendingAgentInputs).values([
        {
          id: "old",
          taskId,
          targetAgentId: agent.id,
          payload: "old",
          kind: "review_notice",
          dispatchClaimedAt: claimedAt,
          deliveryAttemptId: "00000000-0000-4000-8000-000000000201",
          sentSpawnIncarnationId: "00000000-0000-4000-8000-000000000110",
        },
        {
          id: "current",
          taskId,
          targetAgentId: agent.id,
          payload: "current",
          kind: "review_notice",
          dispatchClaimedAt: claimedAt,
          deliveryAttemptId: "00000000-0000-4000-8000-000000000202",
          sentSpawnIncarnationId: incarnation,
        },
      ]);

      await expect(rearmPendingInputClaimsForAgent(db, agent.id)).resolves.toBe(true);

      const rows = await db.select().from(pendingAgentInputs);
      expect(rows.find((row) => row.id === "old")).toEqual(
        expect.objectContaining({
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        }),
      );
      expect(rows.find((row) => row.id === "current")?.deliveryAttemptId).toBe(
        "00000000-0000-4000-8000-000000000202",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rebuilds the command after incarnation replacement before claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, { id: "replace", taskId, agentId: agent.id, payload: "replace" });
      let moved = false;

      await expect(
        dispatchPendingInputsForAgent(db, agent.id, {
          onCommandBuilt: async () => {
            if (moved) return;
            moved = true;
            await db
              .update(agents)
              .set({ turnIncarnationId: "00000000-0000-4000-8000-000000000112" })
              .where(eq(agents.id, agent.id));
          },
        }),
      ).resolves.toBe("sent");

      const sent = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map((call) => call[1])
        .filter((command) => command.type === "SendInput");
      expect(sent).toHaveLength(2);
      expect(sent[0]).toEqual(
        expect.objectContaining({
          expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000111",
        }),
      );
      expect(sent[1]).toEqual(
        expect.objectContaining({
          expectedSpawnIncarnationId: "00000000-0000-4000-8000-000000000112",
        }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("blocks dormant tasks but permits a validator assignment in deliverable assessment", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, {
        id: "assessment",
        taskId,
        agentId: agent.id,
        payload: "validate",
        kind: "assignment",
      });
      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "dormant" })
        .where(eq(taskStates.taskId, taskId));

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("failed");
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(2);
      expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).toBeNull();

      vi.mocked(sendRuntimeCommand).mockClear();
      await db
        .update(taskStates)
        .set({ assessMode: "deliverable" })
        .where(eq(taskStates.taskId, taskId));
      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("queues at the producer gate while dormant and sends once assessment is deliverable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "dormant" })
        .where(eq(taskStates.taskId, taskId));
      const input = {
        taskId,
        targetAgentId: agent.id,
        payload: "review this after dormancy",
        kind: "review_notice",
        interruptAfterInput: false,
        notificationId: "producer-dormancy-gate",
      } as const;

      await expect(deliverOrQueueToAgent(db, input)).resolves.toEqual({ outcome: "queued" });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).toBeNull();

      await db
        .update(taskStates)
        .set({ assessMode: "deliverable" })
        .where(eq(taskStates.taskId, taskId));
      await expect(deliverOrQueueToAgent(db, input)).resolves.toEqual({ outcome: "sent" });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).toBeInstanceOf(
        Date,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dispatches a Result validator assignment to an agent owned by another task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, projectId, workflowId, userId, agent } = await seed(db);
      const validatorTaskId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `baseline:${validatorTaskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
        task: withTaskExecutionPolicy({
          id: validatorTaskId,
          projectId,
          number: 2,
          workflowId,
          slug: "validator-owner",
          title: "Validator owner",
          content: "Validator owner",
          deliveryCode: "not_required",
          resultRequirement: "optional",
          createdBy: userId,
        }),
      });
      await db.update(agents).set({ taskId: validatorTaskId }).where(eq(agents.id, agent.id));
      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "deliverable" })
        .where(eq(taskStates.taskId, taskId));
      await insertInput(db, {
        id: "result-validator-assignment",
        taskId,
        agentId: agent.id,
        payload: "validate Result",
        kind: "assignment",
      });

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("checks dormancy on the row task and the target agent task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, projectId, workflowId, userId, agent } = await seed(db);
      const targetTaskId = ulid();
      await createTaskWithLifecycle(db, {
        commandId: `baseline:${targetTaskId}`,
        ingress: "browser",
        receipt: { scope: "project", scopeId: projectId },
        task: withTaskExecutionPolicy({
          id: targetTaskId,
          projectId,
          number: 3,
          workflowId,
          slug: "dormant-validator-owner",
          title: "Dormant validator owner",
          content: "Dormant validator owner",
          deliveryCode: "not_required",
          resultRequirement: "optional",
          createdBy: userId,
        }),
      });
      await db.update(agents).set({ taskId: targetTaskId }).where(eq(agents.id, agent.id));
      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "deliverable" })
        .where(eq(taskStates.taskId, taskId));
      await db
        .update(taskStates)
        .set({ phase: "assess", assessMode: "dormant" })
        .where(eq(taskStates.taskId, targetTaskId));
      await insertInput(db, {
        id: "target-task-dormant",
        taskId,
        agentId: agent.id,
        payload: "validate after the owner wakes",
        kind: "assignment",
      });

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("failed");
      expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).toBeNull();

      await db
        .update(taskStates)
        .set({ assessMode: "deliverable" })
        .where(eq(taskStates.taskId, targetTaskId));
      vi.mocked(sendRuntimeCommand).mockClear();
      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("queues for an exact live dormancy stop owner and sends after incarnation replacement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, runtimeId, agent, incarnation } = await seed(db);
      await insertInput(db, { id: "parked-worker", taskId, agentId: agent.id, payload: "work" });
      await db
        .update(agents)
        .set({ intentionalStopAt: new Date(), stopReason: "dormancy_park" })
        .where(eq(agents.id, agent.id));
      await db.insert(taskEffects).values({
        id: ulid(),
        originKey: "dormancy-stop-owner",
        taskId,
        effectKind: "runtime_stop",
        target: String(agent.id),
        runtimeId,
        agentId: String(agent.id),
        executionGeneration: agent.executionGeneration,
        spawnIncarnationId: incarnation,
        turnEpoch: agent.turnEpoch,
        originCycle: 0,
        payload: { reason: "dormancy park" },
      });

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("failed");
      expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).toBeNull();

      const replacement = "00000000-0000-4000-8000-000000000113";
      await db
        .update(agents)
        .set({ turnIncarnationId: replacement })
        .where(eq(agents.id, agent.id));
      vi.mocked(sendRuntimeCommand).mockClear();
      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ expectedSpawnIncarnationId: replacement }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { label: "dreaming", patch: { state: "dreaming" as const } },
    { label: "recycle stop pending", patch: { validatorRecycleToken: "recycle-token" } },
  ])("keeps rows queued while the agent is $label", async ({ label, patch }) => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, {
        id: `queued-${label}`,
        taskId,
        agentId: agent.id,
        payload: "wait for the gate owner",
      });
      await db.update(agents).set(patch).where(eq(agents.id, agent.id));

      await expect(ensurePendingInputsDrainable(db, agent.id)).resolves.toBe("queue");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("sends to an errored agent whose process is still live", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, {
        id: "errored-live",
        taskId,
        agentId: agent.id,
        payload: "the live process can still receive this",
      });
      await db.update(agents).set({ state: "errored" }).where(eq(agents.id, agent.id));

      await expect(ensurePendingInputsDrainable(db, agent.id)).resolves.toBe("sent");
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).toBeInstanceOf(
        Date,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["unknown", "errored"] as const)(
    "arms a spawn owner for an owed row when the agent is %s without a process",
    async (state) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { taskId, agent } = await seed(db);
        await insertInput(db, {
          id: `restart-${state}`,
          taskId,
          agentId: agent.id,
          payload: "bring the recipient back",
        });
        await db
          .update(agents)
          .set({ state, pid: null, turnIncarnationId: null })
          .where(eq(agents.id, agent.id));

        await expect(ensurePendingInputsDrainable(db, agent.id)).resolves.toBe("start");
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.map((call) => call[1])
            .filter((command) => command.type === "SendInput"),
        ).toEqual([]);
        const spawnOwners = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.effectKind, "agent_spawn_request"));
        expect(spawnOwners).toHaveLength(1);
        expect(spawnOwners[0]).toMatchObject({
          taskId,
          target: `${String(agent.id)}:${String(agent.executionGeneration)}`,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("drops an owed row when the circuit breaker owns recovery", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, {
        id: "circuit-breaker",
        taskId,
        agentId: agent.id,
        payload: "must not bypass the breaker",
      });
      await db
        .update(agents)
        .set({ state: "errored", errorType: "nudge_loop" })
        .where(eq(agents.id, agent.id));

      await expect(ensurePendingInputsDrainable(db, agent.id)).resolves.toBe("drop");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("terminally drops every row when the target cannot accept more input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, { id: "drop-one", taskId, agentId: agent.id, payload: "one" });
      await insertInput(db, { id: "drop-two", taskId, agentId: agent.id, payload: "two" });
      await db
        .update(agents)
        .set({ shutdownRequestedAt: new Date(), dreamingRequestedAt: null })
        .where(eq(agents.id, agent.id));

      await expect(ensurePendingInputsDrainable(db, agent.id)).resolves.toBe("drop");
      expect(
        await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, agent.id)),
      ).toHaveLength(0);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("settles a framed rejection after its scheduler admission lease ends", async () => {
    const { db, pglite } = await createTestDatabase();
    const ack = Promise.withResolvers<Awaited<ReturnType<typeof sendRuntimeCommand>>>();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, {
        id: "detached-ack",
        taskId,
        agentId: agent.id,
        payload: "retry after pass",
      });
      let leaseHeld = true;
      const checkLease = vi.fn(() =>
        leaseHeld ? Promise.resolve() : Promise.reject(new Error("scheduler pass ended")),
      );
      const admitted = withSchedulerAdmission(db, { beforeCommit: checkLease });
      let sends = 0;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        sends += 1;
        await runSendBoundary(args);
        return sends === 1
          ? ack.promise
          : { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "retry", accepted: true };
      });
      await expect(dispatchPendingInputsForAgent(admitted, agent.id)).resolves.toBe("sent");
      const [first] = await db.select().from(pendingAgentInputs);
      expect(first?.dispatchClaimedAt).not.toBeNull();
      const admissionChecks = checkLease.mock.calls.length;
      expect(admissionChecks).toBeGreaterThan(0);
      leaseHeld = false;
      ack.reject(new CommandAckRejectedError("first", "unknown agent"));
      await flushBackgroundWork();
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
      expect(checkLease).toHaveBeenCalledTimes(admissionChecks);
      const [retried] = await db.select().from(pendingAgentInputs);
      expect(retried?.dispatchClaimedAt).not.toBeNull();
      expect(retried?.deliveryAttemptId).not.toBe(first?.deliveryAttemptId);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { path: "framed", refusals: ["unknown"] },
    { path: "inline", refusals: ["unknown"] },
    { path: "framed", refusals: ["queue full", "unknown"] },
    { path: "inline", refusals: ["queue full", "unknown"] },
  ] as const)(
    "re-reads an unknown-agent refusal once per chain: $path after $refusals",
    async ({ path, refusals }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { taskId, agent } = await seed(db);
        // Refusal chains outlive their test; a fresh row id keeps each case's own.
        await insertInput(db, { id: ulid(), taskId, agentId: agent.id, payload: "p" });
        let sends = 0;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          // The scripted refusals lead; every later send is refused as unknown.
          const refusal = refusals[sends] ?? "unknown";
          sends += 1;
          // Framed: the runtime refuses the written frame. Inline: the refusal
          // settles after the claim commits and before any frame is written.
          if (path === "framed") await runSendBoundary(args);
          else await args[5]?.();
          throw new CommandAckRejectedError(
            "command",
            refusal === "unknown" ? `unknown agent: ${String(agent.id)}` : refusal,
          );
        });
        const clock = useFakeContentionClock();
        try {
          await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe(
            path === "framed" ? "sent" : "failed",
          );
          await flushBackgroundWork();
          // One send per scripted refusal, then exactly one unknown-agent re-read.
          expect(sends).toBe(refusals.length + 1);
          if (refusals.length === 1) expect(clock.elapsed()).toBe(0);
          else {
            // Only the leading contention refusal waits, once, far below 8.5 s.
            expect(clock.elapsed()).toBeGreaterThan(0);
            expect(clock.elapsed()).toBeLessThan(250);
          }
        } finally {
          clock.restore();
        }
        expect((await db.select().from(pendingAgentInputs))[0]).toEqual(
          expect.objectContaining({ dispatchClaimedAt: null, deliveryAttemptId: null }),
        );
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["framed", "inline"] as const)(
    "ends the %s refusal chain at its deadline when the last attempt settles past it",
    async (path) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { taskId, agent } = await seed(db);
        await insertInput(db, { id: ulid(), taskId, agentId: agent.id, payload: "p" });
        let sends = 0;
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          sends += 1;
          if (sends > 3) throw new Error("the retry deadline was reset");
          if (path === "framed") await runSendBoundary(args);
          else await args[5]?.();
          // The second attempt starts inside the 8.5 s window and is refused after it.
          if (sends === 2) await contentionRetryClock.sleep(9_000);
          throw new CommandAckRejectedError("command", "queue full");
        });
        const clock = useFakeContentionClock();
        try {
          await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe(
            path === "framed" ? "sent" : "failed",
          );
          await flushBackgroundWork();
          expect(sends).toBe(2);
          expect(clock.elapsed()).toBeGreaterThanOrEqual(9_000);
        } finally {
          clock.restore();
        }
      } finally {
        await flushBackgroundWork();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("re-reads each queued row's framed unknown-agent refusal once", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, {
        id: ulid(),
        taskId,
        agentId: agent.id,
        payload: "first",
        createdAt: new Date(1_000),
      });
      await insertInput(db, {
        id: ulid(),
        taskId,
        agentId: agent.id,
        payload: "second",
        createdAt: new Date(2_000),
      });
      const sends: string[] = [];
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const command = args[1];
        if (command.type !== "SendInput") throw new Error("expected SendInput");
        sends.push(command.text);
        // Every frame is written, then refused once the pass has moved on.
        await runSendBoundary(args);
        if (sends.length > 12) throw new Error("unknown-agent refusals were not capped");
        throw new CommandAckRejectedError("command", `unknown agent: ${String(agent.id)}`);
      });
      const clock = useFakeContentionClock();
      try {
        await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
        await flushBackgroundWork();
        // A pass never resends a row it framed, and an exhausted chain is not
        // reopened by the pass another row's retry requested.
        expect(sends.filter((text) => text === "first")).toHaveLength(2);
        expect(sends.filter((text) => text === "second")).toHaveLength(2);
        expect(clock.elapsed()).toBe(0);
      } finally {
        clock.restore();
      }
      expect(await db.select().from(pendingAgentInputs)).toEqual([
        expect.objectContaining({ dispatchClaimedAt: null }),
        expect.objectContaining({ dispatchClaimedAt: null }),
      ]);
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it("clears a rejected claim and keeps an ambiguous send claimed", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, runtimeId, agent } = await seed(db);
      await insertInput(db, { id: "rejected", taskId, agentId: agent.id, payload: "retry" });
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        throw new CommandAckRejectedError("command", "queue full");
      });
      // Framed sends resolve the pass; their ACKs settle in the background,
      // where each refusal re-requests a pass until the delivery deadline.
      const clock = useFakeContentionClock();
      try {
        await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
        await waitFor(() => clock.elapsed() >= 8_500, {
          message: "framed refusal retries reached their deadline",
        });
        await flushBackgroundWork();
        expect(clock.elapsed()).toBe(8_500);
      } finally {
        clock.restore();
      }
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(LOCK_TIMEOUT_POLICY_ATTEMPTS);
      expect((await db.select().from(pendingAgentInputs))[0]).toEqual(
        expect.objectContaining({ dispatchClaimedAt: null, deliveryAttemptId: null }),
      );

      vi.mocked(sendRuntimeCommand).mockReset();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args);
        throw new CommandAckLostError({
          runtimeId,
          commandId: "command",
          commandType: "SendInput",
          dispatchedAt: new Date(),
          message: "socket closed",
        });
      });
      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      await flushBackgroundWork();
      expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
      expect((await db.select().from(pendingAgentInputs))[0]?.dispatchClaimedAt).not.toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each([
    { repeated: false, direct: false },
    { repeated: true, direct: false },
    { repeated: false, direct: true },
    { repeated: true, direct: true },
  ])(
    "recovers a pre-send deadlock through the transport, repeated=$repeated direct=$direct",
    async ({ repeated, direct }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { taskId, runtimeId, agent } = await seed(db);
        await insertInput(db, {
          id: "deadlocked-assignment",
          taskId,
          agentId: agent.id,
          payload: "assignment",
          kind: "assignment",
        });
        const clock = useFakeContentionClock();
        await withInputTransport(db, runtimeId, true, async (received) => {
          const attempts: string[] = [];
          const deadlock = dispatchDeadlock();
          let fences = 0;
          const draining = dispatchPendingInputsForAgent(db, agent.id, {
            throwOnDirectFailure: direct,
            onClaimCommitted: (claim) => {
              attempts.push(claim.deliveryAttemptId);
              return Promise.resolve();
            },
            dispatchFence: (dispatch) => {
              fences += 1;
              if (repeated || fences === 1) throw deadlock;
              dispatch();
              return Promise.resolve();
            },
          });
          if (direct && repeated)
            await expect(draining).rejects.toBeInstanceOf(CommandNotDispatchedError);
          else await expect(draining).resolves.toBe(repeated ? "failed" : "sent");
          await flushBackgroundWork();
          // A repeated deadlock retries until the delivery deadline, not once.
          const tries = repeated ? LOCK_TIMEOUT_POLICY_ATTEMPTS : 2;
          expect(fences).toBe(tries);
          if (repeated) expect(clock.elapsed()).toBe(8_500);
          await expect(vi.mocked(sendRuntimeCommand).mock.results[0]?.value).rejects.toMatchObject({
            name: "CommandNotDispatchedError",
            cause: deadlock,
          });
          expect(new Set(attempts).size).toBe(tries);
          const [row] = await db.select().from(pendingAgentInputs);
          expect(row?.deliveryAttemptId).toBe(repeated ? null : attempts[1]);
          if (repeated) {
            expect(received).toEqual([]);
            expect(row).toMatchObject({
              dispatchClaimedAt: null,
              sentSpawnIncarnationId: null,
            });
            expect(await dispatchPendingInputsForAgent(db, agent.id)).toBe("sent");
            await flushBackgroundWork();
          }
          expect(received).toHaveLength(1);
          expect(received[0]?.command).toMatchObject({ type: "SendInput", text: "assignment" });
        }).finally(() => {
          clock.restore();
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["a 256 KiB payload", "a pass at its examination cap"] as const)(
    "retries a repeated pre-send deadlock to its deadline with %s",
    async (shape) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { taskId, runtimeId, agent } = await seed(db);
        const base = Date.now() - 60_000;
        const heldIds = new Set<string>();
        if (shape === "a pass at its examination cap") {
          // Earlier rows the pass examines and leaves in place: each is
          // charged against the examination cap before the deadlocking row.
          for (let i = 0; i < PENDING_INPUT_FLUSH_MAX_EXAMINED - 1; i += 1) {
            const id = `held-${String(i).padStart(2, "0")}`;
            heldIds.add(id);
            await insertInput(db, {
              id,
              taskId,
              agentId: agent.id,
              payload: "held",
              createdAt: new Date(base + i),
            });
          }
          const actual = await vi.importActual<
            typeof import("@/server/integrations/routing/decision-runtime-order")
          >("@/server/integrations/routing/decision-runtime-order");
          vi.mocked(decisionRuntimeInputReady).mockImplementation((tx, row, owner) =>
            row.id !== undefined && heldIds.has(row.id)
              ? Promise.resolve(false)
              : actual.decisionRuntimeInputReady(tx, row, owner),
          );
        }
        await insertInput(db, {
          id: "deadlocked-large",
          taskId,
          agentId: agent.id,
          payload: shape === "a 256 KiB payload" ? "x".repeat(256 * 1024) : "assignment",
          kind: "assignment",
          createdAt: new Date(base + 1_000),
        });
        const clock = useFakeContentionClock();
        try {
          await withInputTransport(db, runtimeId, true, async (received) => {
            const deadlock = dispatchDeadlock();
            let fences = 0;
            await expect(
              dispatchPendingInputsForAgent(db, agent.id, {
                throwOnDirectFailure: true,
                dispatchFence: () => {
                  fences += 1;
                  throw deadlock;
                },
              }),
            ).rejects.toBeInstanceOf(CommandNotDispatchedError);
            await flushBackgroundWork();
            expect(fences).toBe(LOCK_TIMEOUT_POLICY_ATTEMPTS);
            expect(clock.elapsed()).toBe(8_500);
            expect(received).toEqual([]);
          });
        } finally {
          clock.restore();
          vi.mocked(decisionRuntimeInputReady).mockReset();
          const actual = await vi.importActual<
            typeof import("@/server/integrations/routing/decision-runtime-order")
          >("@/server/integrations/routing/decision-runtime-order");
          vi.mocked(decisionRuntimeInputReady).mockImplementation(actual.decisionRuntimeInputReady);
        }
        const [row] = await db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, "deadlocked-large"));
        expect(row).toMatchObject({ dispatchClaimedAt: null, deliveryAttemptId: null });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["plan", "result"] as const)(
    "keeps a direct %s validation running after a pre-dispatch deadlock",
    async (kind) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldVerifiedGitTask(db, {
          taskStatus: kind === "plan" ? "planning" : "running",
        });
        const topology = await createValidatorTopology(db, s, { count: 1 });
        const instance = topology.validators[0]?.agent;
        if (!instance) throw new Error("validator missing");
        const validatorId = instance.id;
        const prepared = await preparedValidatorFor(db, { ...instance, taskId: s.taskId });
        const runtime = await createTestRuntime(db, { accountId: s.accountId });
        await db
          .update(agents)
          .set({
            runtimeId: runtime.runtimeId,
            executionRepo: prepared.executionRepo,
            executionProjectId: s.projectId,
            state: "idle",
            pid: 42,
            turnIncarnationId: crypto.randomUUID(),
          })
          .where(eq(agents.id, validatorId));
        const result = kind === "result" ? await seedSubmittedResultV2(db, s.taskId) : null;
        if (kind === "plan")
          await installExactCurrentPlanSnapshot(db, {
            planId: ulid(),
            taskId: s.taskId,
            content: "Review this plan",
          });
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        const [validator] = await db.select().from(agents).where(eq(agents.id, validatorId));
        const [coordinator] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
        if (!task || !validator || !coordinator)
          throw new Error("validation request fixture missing");
        await withInputTransport(db, runtime.runtimeId, true, async (received) => {
          if (!currentAuthority) throw new Error("runtime authority missing");
          const fence = vi.spyOn(currentAuthority, "runFenced");
          const { sendRuntimeCommand: send } = await vi.importActual<
            typeof import("@/server/runtime/commands")
          >("@/server/runtime/commands");
          let injected = false;
          vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
            const beforeDispatch = args[5];
            args[5] = async () => {
              await beforeDispatch?.();
              if (!injected) {
                injected = true;
                fence.mockRejectedValueOnce(dispatchDeadlock());
              }
            };
            return send(...args);
          });
          try {
            const input = {
              task: withTaskExecutionPolicy(task),
              prepared,
              coordinator,
              automatic: true,
              commandId: `deadlocked-${kind}-validation`,
              ingress: "mcp_agent" as const,
            };
            const requested = result
              ? await requestResultValidationLifecycle(db, {
                  ...input,
                  resultAttempt: {
                    projectId: s.projectId,
                    resultId: result.resultId,
                    attemptId: result.attemptId,
                    commitSha: null,
                  },
                })
              : await requestPlanValidationLifecycle(db, {
                  ...input,
                  assignmentContent: "Review the plan",
                });
            expect(injected).toBe(true);
            await flushBackgroundWork();
            expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(2);
            expect(received).toHaveLength(1);
            expect(received[0]?.command).toMatchObject({
              type: "SendInput",
              agentId: String(validatorId),
            });
            const [pass] = await db
              .select()
              .from(validations)
              .where(eq(validations.id, requested.validationId));
            expect(pass).toMatchObject({ status: "running", deliveredAt: null });
            expect(
              (
                await db
                  .select()
                  .from(validationRounds)
                  .where(eq(validationRounds.id, pass?.roundId ?? "missing"))
              )[0]?.status,
            ).toBe("running");
            expect(
              (
                await db
                  .select()
                  .from(todos)
                  .where(eq(todos.id, pass?.assignmentTodoId ?? "missing"))
              )[0]?.completed,
            ).toBe(false);
            const [pending] = await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.targetAgentId, validatorId));
            expect(pending?.deliveryAttemptId).toEqual(expect.any(String));
          } finally {
            fence.mockRestore();
          }
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["post-dispatch deadlock", "lost ACK"] as const)(
    "keeps the committed claim for %s through the transport",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { taskId, runtimeId, agent } = await seed(db);
        await insertInput(db, {
          id: "uncertain-assignment",
          taskId,
          agentId: agent.id,
          payload: "assignment",
          kind: "assignment",
        });
        await withInputTransport(db, runtimeId, failure !== "lost ACK", async (received) => {
          const draining = dispatchPendingInputsForAgent(db, agent.id, {
            throwOnDirectFailure: true,
            dispatchFence: (dispatch) => {
              dispatch();
              if (failure === "post-dispatch deadlock") throw dispatchDeadlock();
              return Promise.resolve();
            },
          });
          // A framed send resolves at the frame write; its lost ACK keeps the claim.
          if (failure === "lost ACK") await expect(draining).resolves.toBe("sent");
          else await expect(draining).rejects.toBeInstanceOf(CommandAckLostError);
          expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
          expect((await db.select().from(pendingAgentInputs))[0]?.deliveryAttemptId).toEqual(
            expect.any(String),
          );
          expect(await dispatchPendingInputsForAgent(db, agent.id)).toBe("empty");
          expect(vi.mocked(sendRuntimeCommand)).toHaveBeenCalledTimes(1);
          await waitFor(() => received.length === 1, { message: "input reached the runtime" });
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it.each(["typed refusal", "statement timeout"] as const)(
    "clears the committed claim of a direct drain whose final fence fails before dispatch (%s)",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { taskId, runtimeId, agent } = await seed(db);
        await insertInput(db, {
          id: "unsent-assignment",
          taskId,
          agentId: agent.id,
          payload: "assignment",
          kind: "assignment",
        });
        class InputFenceRefusal extends Error {}
        const error =
          failure === "typed refusal"
            ? new InputFenceRefusal("source refused")
            : statementTimeout();
        await withInputTransport(db, runtimeId, true, async (received) => {
          const draining = dispatchPendingInputsForAgent(db, agent.id, {
            throwOnDirectFailure: true,
            dispatchFence: () => {
              throw error;
            },
          });
          await expect(draining).rejects.toBeInstanceOf(CommandNotDispatchedError);
          await expect(draining).rejects.toMatchObject({ cause: error });
          expect(received).toEqual([]);
          expect((await db.select().from(pendingAgentInputs))[0]).toMatchObject({
            dispatchClaimedAt: null,
            deliveryAttemptId: null,
          });
          expect(await dispatchPendingInputsForAgent(db, agent.id)).toBe("sent");
          await waitFor(() => received.length === 1, { message: "input reached the runtime" });
          expect(received[0]?.command).toMatchObject({ type: "SendInput", text: "assignment" });
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("lets correlated consumption win when the same SendInput loses its acknowledgement", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, runtimeId, agent, incarnation } = await seed(db);
      await insertInput(db, {
        id: "consumed-before-ack-loss",
        taskId,
        agentId: agent.id,
        payload: "consume before the acknowledgement disappears",
      });
      let consumptionWon = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, async () => {
          const command = args[1];
          if (command.type !== "SendInput" || command.deliveryAttemptId === undefined) {
            throw new Error("expected a correlated SendInput");
          }
          consumptionWon = await consumeDeliveredInput(db, {
            agentId: agent.id,
            executionGeneration: agent.executionGeneration,
            spawnIncarnationId: incarnation,
            deliveryAttemptId: command.deliveryAttemptId,
          });
        });
        throw new CommandAckLostError({
          runtimeId,
          commandId: "lost-after-consumption",
          commandType: "SendInput",
          dispatchedAt: new Date(),
          message: "socket closed after the runtime consumed the command",
        });
      });

      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("sent");
      await flushBackgroundWork();
      expect(consumptionWon).toBe(true);
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      await expect(dispatchPendingInputsForAgent(db, agent.id)).resolves.toBe("empty");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("applies started and dropped terminal dispositions in either order without resurrection", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent, incarnation } = await seed(db);
      for (const id of ["started-first", "dropped-first"]) {
        await insertInput(db, { id, taskId, agentId: agent.id, payload: id });
      }
      const startedClaim = { id: "started-first", deliveryAttemptId: crypto.randomUUID() };
      const droppedClaim = { id: "dropped-first", deliveryAttemptId: crypto.randomUUID() };
      const claims = [startedClaim, droppedClaim];
      for (const claim of claims) {
        await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId: claim.deliveryAttemptId,
            sentSpawnIncarnationId: incarnation,
          })
          .where(eq(pendingAgentInputs.id, claim.id));
      }

      await expect(
        consumeDeliveredInput(db, {
          agentId: agent.id,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: incarnation,
          deliveryAttemptId: startedClaim.deliveryAttemptId,
        }),
      ).resolves.toBe(true);
      await expect(
        terminallyRemovePendingInput(db, {
          identity: { ...startedClaim, sentSpawnIncarnationId: incarnation },
          reason: "dropped",
        }),
      ).resolves.toMatchObject({ removed: false });

      await expect(
        terminallyRemovePendingInput(db, {
          identity: { ...droppedClaim, sentSpawnIncarnationId: incarnation },
          reason: "dropped",
          runtimeCopySettled: true,
        }),
      ).resolves.toMatchObject({ removed: true });
      await expect(
        consumeDeliveredInput(db, {
          agentId: agent.id,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: incarnation,
          deliveryAttemptId: droppedClaim.deliveryAttemptId,
        }),
      ).resolves.toBe(false);

      await expect(
        consumeDeliveredInput(db, {
          agentId: agent.id,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: incarnation,
          deliveryAttemptId: startedClaim.deliveryAttemptId,
        }),
      ).resolves.toBe(false);
      await expect(
        terminallyRemovePendingInput(db, {
          identity: { ...droppedClaim, sentSpawnIncarnationId: incarnation },
          reason: "dropped",
          runtimeCopySettled: true,
        }),
      ).resolves.toMatchObject({ removed: false });
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("a failed drain after a sent prefix retains backoff rather than bounded continuation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, {
        id: "prefix",
        taskId,
        agentId: agent.id,
        payload: "first",
        createdAt: new Date(1),
      });
      await insertInput(db, {
        id: "failure",
        taskId,
        agentId: agent.id,
        payload: "second",
        createdAt: new Date(2),
      });
      let calls = 0;
      vi.mocked(sendRuntimeCommand).mockImplementation((...args) => {
        if (++calls === 1) return acceptRuntimeCommand(...args);
        return Promise.reject(new CommandNotDispatchedError("transport unavailable"));
      });
      let progress: PendingInputDrainProgress | undefined;
      expect(
        await dispatchPendingInputsForAgent(db, agent.id, {
          onDrainProgress: (observed) => {
            progress = observed;
          },
        }),
      ).toBe("sent");
      expect(progress).toMatchObject({ sent: 1, removed: 0, bounded: false });
      expect(await pendingInputDrainFollowup(db, agent.id, progress)).toEqual({
        more: true,
        nextDueAt: null,
      });
      await flushBackgroundWork();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("clears a takeover before the socket write", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, { id: "takeover", taskId, agentId: agent.id, payload: "takeover" });
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await args[5]?.();
        throw new SessionSupersededError("socket replaced before write");
      });

      const progress = vi.fn();
      await expect(
        dispatchPendingInputsForAgent(db, agent.id, { onDrainProgress: progress }),
      ).resolves.toBe("failed");
      expect(progress).toHaveBeenLastCalledWith(
        expect.objectContaining({ sent: 0, removed: 0, bounded: false }),
      );
      expect((await db.select().from(pendingAgentInputs))[0]).toEqual(
        expect.objectContaining({ dispatchClaimedAt: null, deliveryAttemptId: null }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not report a frame when the socket is invalidated inside the final fence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent } = await seed(db);
      await insertInput(db, { id: "invalidated", taskId, agentId: agent.id, payload: "x" });
      let written = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await args[5]?.();
        // The transport's dispatch after its socket was invalidated while the
        // fence held its locks: it refuses and throws through the fence.
        await args[6]?.(() => {
          throw new SessionSupersededError("socket invalidated before write");
        });
        written = true;
        return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "x", accepted: true };
      });

      await expect(
        dispatchPendingInputsForAgent(db, agent.id, { throwOnDirectFailure: true }),
      ).rejects.toBeInstanceOf(SessionSupersededError);

      expect(written).toBe(false);
      expect((await db.select().from(pendingAgentInputs))[0]).toEqual(
        expect.objectContaining({ dispatchClaimedAt: null, deliveryAttemptId: null }),
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("recovers a pre-send lock timeout (55P03) in the final fence instead of stranding the claim", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, runtimeId, agent } = await seed(db);
      await insertInput(db, {
        id: "lock-timeout-chat",
        taskId,
        agentId: agent.id,
        payload: "chat",
      });
      await withInputTransport(db, runtimeId, true, async (received) => {
        const lockTimeout = new DrizzleQueryError(
          "select id from tasks for no key update",
          [],
          Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }),
        );
        let fences = 0;
        await expect(
          dispatchPendingInputsForAgent(db, agent.id, {
            dispatchFence: (dispatch) => {
              fences += 1;
              if (fences === 1) throw lockTimeout;
              dispatch();
              return Promise.resolve();
            },
          }),
        ).resolves.toBe("sent");
        await flushBackgroundWork();
        expect(fences).toBe(2);
        expect(received).toHaveLength(1);
        expect(received[0]?.command).toMatchObject({ type: "SendInput", text: "chat" });
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("revalidates a pre-send statement timeout (57014) in the final fence and sends", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, runtimeId, agent } = await seed(db);
      await insertInput(db, { id: "timeout-chat", taskId, agentId: agent.id, payload: "chat" });
      await withInputTransport(db, runtimeId, true, async (received) => {
        let fences = 0;
        await expect(
          dispatchPendingInputsForAgent(db, agent.id, {
            dispatchFence: (dispatch) => {
              fences += 1;
              if (fences === 1) throw statementTimeout();
              dispatch();
              return Promise.resolve();
            },
          }),
        ).resolves.toBe("sent");
        await flushBackgroundWork();
        expect(fences).toBe(2);
        expect(received).toHaveLength(1);
        expect(received[0]?.command).toMatchObject({ type: "SendInput", text: "chat" });
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries a committed input after its unavailable-uploads note publication fails", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, runtimeId, agent, incarnation } = await seed(db);
      const id = "unavailable-upload";
      const missingId = crypto.randomUUID();
      await insertInput(db, {
        id,
        taskId,
        agentId: agent.id,
        payload: `Read [the attachment](upload://${missingId})`,
      });
      // Bypass the collecting wrapper to exercise publication after the claim transaction.
      const nonCollectingDb = drizzlePglite({ client: pglite, relations: appRelations });
      const readClaim = async () =>
        (await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, id)))[0];
      const notes = () =>
        db
          .select()
          .from(events)
          .where(eq(events.dedupeKey, `pending-input:${id}:unavailable-uploads`));
      await withInputTransport(db, runtimeId, true, async (received) => {
        const fault = new Error("publication failed");
        let claimedAtPublication: Awaited<ReturnType<typeof readClaim>>;
        const publish = vi
          .spyOn(EmittedSystemInputs.prototype, "publish")
          .mockImplementationOnce(async () => {
            claimedAtPublication = await readClaim();
            throw fault;
          });
        try {
          await expect(
            dispatchPendingInputsForAgent(nonCollectingDb, agent.id, {
              throwOnDirectFailure: true,
            }),
          ).rejects.toMatchObject({ name: "CommandNotDispatchedError", cause: fault });
        } finally {
          publish.mockRestore();
        }
        expect(claimedAtPublication?.dispatchClaimedAt).toBeInstanceOf(Date);
        expect(typeof claimedAtPublication?.deliveryAttemptId).toBe("string");
        expect(claimedAtPublication?.sentSpawnIncarnationId).toBe(incarnation);
        expect(received).toEqual([]);
        expect(await readClaim()).toMatchObject({
          dispatchClaimedAt: null,
          deliveryAttemptId: null,
          sentSpawnIncarnationId: null,
        });
        expect(await notes()).toHaveLength(1);

        await expect(dispatchPendingInputsForAgent(nonCollectingDb, agent.id)).resolves.toBe(
          "sent",
        );
        await flushBackgroundWork();
        expect(received).toHaveLength(1);
        const sent = received[0]?.command;
        if (sent?.type !== "SendInput") throw new Error("missing SendInput frame");
        expect(sent.text).toContain(`[attachment unavailable: ${missingId}]`);
        const retried = await readClaim();
        expect(retried?.deliveryAttemptId).toBe(sent.deliveryAttemptId);
        expect(retried?.sentSpawnIncarnationId).toBe(incarnation);
        expect(retried?.deliveryAttemptId).not.toBe(claimedAtPublication?.deliveryAttemptId);
        expect(await notes()).toHaveLength(1);
      });
    } finally {
      await flushBackgroundWork();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["final fence statement timeout", "claim hook throw"] as const)(
    "leaves a proven-unsent input unclaimed for a later pass after a %s",
    async (failure) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const { taskId, runtimeId, agent } = await seed(db);
        await insertInput(db, { id: "unsent-chat", taskId, agentId: agent.id, payload: "chat" });
        await withInputTransport(db, runtimeId, true, async (received) => {
          let attempts = 0;
          await expect(
            dispatchPendingInputsForAgent(
              db,
              agent.id,
              failure === "claim hook throw"
                ? {
                    onClaimCommitted: () => {
                      attempts += 1;
                      throw new Error("hook failed");
                    },
                  }
                : {
                    dispatchFence: () => {
                      attempts += 1;
                      throw statementTimeout();
                    },
                  },
            ),
          ).resolves.toBe("failed");
          // One revalidation retry, then the pass ends with the row unclaimed.
          expect(attempts).toBe(2);
          expect(received).toEqual([]);
          expect((await db.select().from(pendingAgentInputs))[0]).toMatchObject({
            dispatchClaimedAt: null,
            deliveryAttemptId: null,
          });
          expect(await dispatchPendingInputsForAgent(db, agent.id)).toBe("sent");
          await flushBackgroundWork();
          expect(received).toHaveLength(1);
          expect(received[0]?.command).toMatchObject({ type: "SendInput", text: "chat" });
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("pending input cancellation receipts", () => {
  it("cancels each claimed app-side deletion once with its original identity", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, runtimeId, agent, incarnation } = await seed(db);
      for (const reason of [
        "consumed",
        "dropped",
        "ttl",
        "task_terminal",
        "deliberate_stop",
      ] as const) {
        const id = ulid();
        const deliveryAttemptId = crypto.randomUUID();
        await insertInput(db, { id, taskId, agentId: agent.id, payload: "held input" });
        await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId,
            sentSpawnIncarnationId: incarnation,
          })
          .where(eq(pendingAgentInputs.id, id));
        const identity = { id, deliveryAttemptId, sentSpawnIncarnationId: incarnation };
        expect(await terminallyRemovePendingInput(db, { identity, reason })).toMatchObject({
          removed: true,
        });
        expect(await terminallyRemovePendingInput(db, { identity, reason })).toMatchObject({
          removed: false,
        });
        const cancellations = await db
          .select()
          .from(pendingInputCancellations)
          .where(eq(pendingInputCancellations.deliveryAttemptId, deliveryAttemptId));
        expect(cancellations).toHaveLength(1);
        expect(cancellations[0]).toMatchObject({
          agentId: agent.id,
          runtimeId,
          spawnIncarnationId: incarnation,
          deliveryAttemptId,
        });
      }
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not cancel an unclaimed deletion, stale identity, or exact runtime receipt", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent, incarnation } = await seed(db);
      const unclaimed = ulid();
      await insertInput(db, { id: unclaimed, taskId, agentId: agent.id, payload: "unsent" });
      expect(
        await terminallyRemovePendingInput(db, {
          identity: { id: unclaimed, deliveryAttemptId: null, sentSpawnIncarnationId: null },
          reason: "consumed",
        }),
      ).toMatchObject({ removed: true });
      for (const receipt of ["started", "dropped"] as const) {
        const id = ulid();
        const deliveryAttemptId = crypto.randomUUID();
        await insertInput(db, { id, taskId, agentId: agent.id, payload: receipt });
        await db
          .update(pendingAgentInputs)
          .set({
            dispatchClaimedAt: new Date(),
            deliveryAttemptId,
            sentSpawnIncarnationId: incarnation,
          })
          .where(eq(pendingAgentInputs.id, id));
        expect(
          await terminallyRemovePendingInput(db, {
            identity: {
              id,
              deliveryAttemptId: crypto.randomUUID(),
              sentSpawnIncarnationId: incarnation,
            },
            reason: "dropped",
          }),
        ).toMatchObject({ removed: false });
        if (receipt === "started") {
          expect(
            await consumeDeliveredInput(db, {
              agentId: agent.id,
              executionGeneration: agent.executionGeneration,
              spawnIncarnationId: incarnation,
              deliveryAttemptId,
            }),
          ).toBe(true);
        } else {
          expect(
            await terminallyRemovePendingInput(db, {
              identity: { id, deliveryAttemptId, sentSpawnIncarnationId: incarnation },
              reason: "dropped",
              runtimeCopySettled: true,
            }),
          ).toMatchObject({ removed: true });
        }
      }
      expect(await db.select().from(pendingInputCancellations)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rolls back both the claimed deletion and cancellation reservation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, agent, incarnation } = await seed(db);
      const id = ulid();
      const deliveryAttemptId = crypto.randomUUID();
      await insertInput(db, { id, taskId, agentId: agent.id, payload: "keep on rollback" });
      await db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId,
          sentSpawnIncarnationId: incarnation,
        })
        .where(eq(pendingAgentInputs.id, id));
      await expect(
        db.transaction(async (tx) => {
          await terminallyRemovePendingInput(tx, {
            identity: { id, deliveryAttemptId, sentSpawnIncarnationId: incarnation },
            reason: "task_terminal",
          });
          expect(await tx.select().from(pendingInputCancellations)).toHaveLength(1);
          throw new Error("rollback deletion");
        }),
      ).rejects.toThrow("rollback deletion");
      expect(await db.select().from(pendingAgentInputs)).toHaveLength(1);
      expect(await db.select().from(pendingInputCancellations)).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("removes a claimed input after its runtime is deleted and commits task closure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { taskId, runtimeId, agent, incarnation } = await seed(db);
      const id = ulid();
      const deliveryAttemptId = crypto.randomUUID();
      await insertInput(db, { id, taskId, agentId: agent.id, payload: "deleted runtime" });
      await db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId,
          sentSpawnIncarnationId: incarnation,
        })
        .where(eq(pendingAgentInputs.id, id));
      await db.delete(runtimes).where(eq(runtimes.id, runtimeId));
      await db.transaction(async (tx) => {
        await tx
          .update(taskStates)
          .set({
            phase: "closed",
            outcome: "abandoned",
            closureCause: "user",
            finishedAt: new Date(),
          })
          .where(eq(taskStates.taskId, taskId));
        expect(
          await terminallyRemovePendingInput(tx, {
            identity: { id, deliveryAttemptId, sentSpawnIncarnationId: incarnation },
            reason: "task_terminal",
          }),
        ).toMatchObject({ removed: true });
      });
      expect(await db.select().from(pendingAgentInputs)).toEqual([]);
      expect(await db.select().from(pendingInputCancellations)).toEqual([]);
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, taskId)))[0]?.phase,
      ).toBe("closed");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("pending input dispatch error taxonomy", () => {
  const lost = new CommandAckLostError({
    runtimeId: "runtime",
    commandId: "command",
    commandType: "SendInput",
    dispatchedAt: new Date(),
    message: "lost",
  });

  it("checks acknowledgement loss before its SessionSupersededError superclass", () => {
    expect(classifyPendingInputDispatchError(lost, true)).toBe("leave_claim");
    expect(
      classifyPendingInputDispatchError(
        new CommandAckTimeoutError({
          runtimeId: "runtime",
          commandId: "command",
          commandType: "SendInput",
          dispatchedAt: new Date(),
          timeoutMs: 30_000,
        }),
        true,
      ),
    ).toBe("leave_claim");
    expect(classifyPendingInputDispatchError(new SessionSupersededError("takeover"), true)).toBe(
      "clear_and_retry",
    );
  });

  it("separates proven no-send errors from unknown pre and post-claim failures", () => {
    expect(
      classifyPendingInputDispatchError(new CommandAckRejectedError("command", "no"), true),
    ).toBe("clear_and_retry");
    expect(
      classifyPendingInputDispatchError(new CommandNotDispatchedError("no socket"), true),
    ).toBe("clear_and_retry");
    expect(classifyPendingInputDispatchError(new Error("before"), false)).toBe("no_claim");
    expect(classifyPendingInputDispatchError(new Error("after"), true)).toBe("leave_claim");
  });
});
