import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";
import type { RawData as WsRawData } from "ws";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import type { PGlite } from "@electric-sql/pglite";
import * as dbHelpers from "../helpers/db";
import * as runtimeConnections from "@/server/runtime/connection";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { drainPendingInputsForRuntime } from "@/server/engine/delivery";
import {
  signalEnvelope,
  TEST_CONNECTION_ID,
  TEST_EXECUTION_IDENTITY,
} from "../helpers/runtime-signal";
import { describe, expect, it, beforeEach, vi } from "vitest";
import WebSocket from "../helpers/runtime-test-websocket";
import {
  authorityForRuntime,
  markRuntimeReady,
  localReadySessions,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import {
  RUNTIME_PROTOCOL_VERSION,
  controlPlaneToRuntimeMessageSchema,
  signalAckSchema,
} from "@/server/runtime/protocol";
import {
  agents,
  events,
  tasks,
  runtimes,
  taskStates,
  taskFollowupCycleOwners,
  type ValidationEffort,
} from "@/server/db/schema";
import { eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { resolveTaskState } from "@/server/task-state/resolve";
import { actionCredentials } from "../helpers/action-envelope";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import {
  startRuntimeWsTestServer,
  type RuntimeWsTestServerOptions,
} from "../helpers/runtime-ws-server";
import { formatPrePlanChangesNudge } from "@/server/engine/messages";
beforeEach(() => {
  resetRuntimeConnectionsForTests();
});

function wsRawToUtf8(raw: WsRawData): string {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

function handshakeMessage(runtimeId: string, apiKey: string) {
  return JSON.stringify(
    signalEnvelope({
      connectionId: TEST_CONNECTION_ID,
      type: "Handshake",
      store: { encrypted: false, tokenKid: null },
      runtimeId,
      apiKey,
      version: "test",
      capabilities: [],
      availableAdapters: [{ id: "claude", name: "Claude", models: [] }],
    }),
  );
}

function worktreeChangedMessage(agentId: number, dirty: boolean) {
  return signalEnvelope({
    uncommittedOnly: true as const,
    type: "WorktreeChanged",
    agentId: String(agentId),
    dirty,
    changedFiles: dirty
      ? [
          {
            path: "src/foo.ts",
            additions: 1,
            deletions: 1,
            kind: "modified",
          },
        ]
      : [],
  });
}

interface CapturedCommand {
  commandId: string;
  command: {
    type: string;
    agentId?: string | number;
    text?: string;
    expectedExecutionGeneration?: number;
    expectedSpawnIncarnationId?: string;
  };
}

function prePlanNudgeCommands(commands: CapturedCommand[], agentId: number): CapturedCommand[] {
  return commands.filter(
    ({ command }) =>
      command.agentId === String(agentId) &&
      (command.type === "SendInput" || command.type === "InterruptAgent"),
  );
}

interface OwnedConnection {
  ws: WebSocket;
  pending: Set<Promise<void>>;
  errors: Error[];
}
const ownedConnections = new Set<OwnedConnection>();
type RuntimeServer = Awaited<ReturnType<typeof startRuntimeWsTestServer>>;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function startPrePlanServer(db: TestDb, options: RuntimeWsTestServerOptions = {}) {
  return startRuntimeWsTestServer({
    ...options,
    afterSignal: async (signal, ctx) => {
      if (ctx.runtimeId) {
        await drainPendingInputsForRuntime(db, ctx.runtimeId);
        await runEffectSweep(db, { kinds: ["input_interrupt"] });
      }
      await options.afterSignal?.(signal, ctx);
    },
  });
}

async function joinCommandWork(connection: OwnedConnection) {
  while (connection.pending.size > 0) await Promise.all([...connection.pending]);
  if (connection.errors.length > 0) {
    throw new AggregateError(connection.errors.splice(0), "Runtime command callback failed");
  }
}

async function connectAndHandshake(
  port: number,
  runtimeId: string,
  apiKey: string,
  /** Runs before this command is acked, so a test can commit state mid-dispatch. */
  beforeAck?: (command: CapturedCommand) => Promise<void>,
): Promise<{ ws: WebSocket; sentCommands: CapturedCommand[] }> {
  const sentCommands: CapturedCommand[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  const connection: OwnedConnection = { ws, pending: new Set(), errors: [] };
  ownedConnections.add(connection);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.on("message", (raw) => {
    let json: JsonValue;
    try {
      json = jsonValueSchema.parse(JSON.parse(wsRawToUtf8(raw)));
    } catch {
      return;
    }
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(json);
    if (!parsed.success) return;
    const captured = { commandId: parsed.data.commandId, command: parsed.data.command };
    sentCommands.push(captured);
    const work = Promise.resolve()
      .then(() => beforeAck?.(captured))
      .catch((error) => {
        connection.errors.push(error instanceof Error ? error : new Error(String(error)));
      })
      .then(() => {
        if (ws.readyState !== WebSocket.OPEN) return;
        ws.send(
          JSON.stringify({
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: captured.commandId,
            accepted: true,
          }),
        );
      })
      .catch((error) => {
        connection.errors.push(error instanceof Error ? error : new Error(String(error)));
      });
    connection.pending.add(work);
    void work.then(() => connection.pending.delete(work));
  });
  ws.send(handshakeMessage(runtimeId, apiKey));
  const admission = ws.waitForAdmission();
  const settledAdmission = admission.then(
    () => undefined,
    () => undefined,
  );
  connection.pending.add(settledAdmission);
  void settledAdmission.then(() => connection.pending.delete(settledAdmission));
  await admission;
  const authority = authorityForRuntime(runtimeId);
  expect(authority?.connectionId).toBe(TEST_CONNECTION_ID);
  if (!authority) throw new Error("Admitted runtime is missing its exact session");
  markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
  return { ws, sentCommands };
}

async function sendWorktreeChanged(ws: WebSocket, agentId: number, dirty: boolean) {
  const frame = worktreeChangedMessage(agentId, dirty);
  let cleanup: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        cleanup?.();
        if (error) reject(error);
        else resolve();
      };
      const onMessage = (raw: WsRawData) => {
        let json: JsonValue;
        try {
          json = jsonValueSchema.parse(JSON.parse(wsRawToUtf8(raw)));
        } catch {
          return;
        }
        const ack = signalAckSchema.safeParse(json);
        if (ack.success && ack.data.signalId === frame.signalId) finish();
      };
      const onClose = (code: number, reason: Buffer) => {
        finish(
          new Error(`Runtime closed before signal ACK (${String(code)}): ${reason.toString()}`),
        );
      };
      const timer = setTimeout(() => {
        finish(new Error(`Missing WorktreeChanged ACK: ${frame.signalId}`));
      }, 10_000);
      cleanup = () => {
        clearTimeout(timer);
        ws.off("message", onMessage);
        ws.off("close", onClose);
      };
      ws.on("message", onMessage);
      ws.once("close", onClose);
      ws.send(JSON.stringify(frame));
    });
  } finally {
    cleanup?.();
  }
  const connection = [...ownedConnections].find((owned) => owned.ws === ws);
  if (!connection) throw new Error("Runtime client has no test owner");
  await joinCommandWork(connection);
}

async function disposeRuntimeTest(server: RuntimeServer, pglite: PGlite) {
  const connections = [...ownedConnections];
  const results = await Promise.allSettled(connections.map(({ ws }) => closeWs(ws)));
  try {
    results.push(...(await Promise.allSettled([server.close()])));
    results.push(
      ...(await Promise.allSettled([
        server.idle(),
        ...connections.map((connection) => joinCommandWork(connection)),
      ])),
    );
  } finally {
    for (const connection of connections) ownedConnections.delete(connection);
    await destroyTestDatabase(pglite);
  }
  const failure = results.find((result) => result.status === "rejected");
  if (failure?.status === "rejected") throw failure.reason;
}

function closeWs(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) {
      resolve();
      return;
    }
    ws.once("close", () => {
      resolve();
    });
    ws.terminate();
  });
}

async function scaffoldPrePlanTask(
  db: TestDb,
  runtimeId: string,
  opts: {
    taskStatus: "planning" | "running";
    requirePlanApproval: boolean;
    validationEffort?: ValidationEffort;
  },
): Promise<ScaffoldResult & { workerAgentId: number }> {
  const scaffold = await scaffoldTask(db, {
    taskStatus: opts.taskStatus,
    requirePlanApproval: opts.requirePlanApproval,
    coordinatorState: "idle",
    workerState: "working",
    withRuntime: {
      coordinatorRuntimeId: runtimeId,
      workerRuntimeId: runtimeId,
    },
  });
  if (!scaffold.worker) throw new Error("pre-plan fixture requires a worker");
  if (opts.validationEffort) {
    await db
      .update(tasks)
      .set({ validationEffort: opts.validationEffort })
      .where(eq(tasks.id, scaffold.taskId));
  }
  await db
    .update(agents)
    .set({
      executionGeneration: TEST_EXECUTION_IDENTITY.executionGeneration,
      turnIncarnationId: TEST_EXECUTION_IDENTITY.spawnIncarnationId,
      turnEpoch: TEST_EXECUTION_IDENTITY.turnEpoch,
    })
    .where(inArray(agents.id, [scaffold.coordinator.id, scaffold.worker.id]));
  return { ...scaffold, workerAgentId: scaffold.worker.id };
}

function planApprovalCaller(db: TestDb, scaffold: ScaffoldResult) {
  return taskOrchestrationRouter.createCaller({
    db,
    session: {
      session: {
        id: "sess-pre-plan-nudge",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "test",
        email: "pre-plan-nudge@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  });
}

// Keep global fake-timer inventory cases before DB/socket fixtures that retain per-file resources.
function isolatedAdmissionWait() {
  const nativeDate = Date;
  let now = 0;
  // ws's transport-free server constructor requires options omitted by its null overload.
  const ws = Reflect.construct(WebSocket, [null, undefined, { autoPong: true }]) as WebSocket;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now);
  ws.admissionRuntimeId = "isolated-admission-runtime";
  ws.admissionConnectionId = TEST_CONNECTION_ID;
  const readyState = vi.spyOn(ws, "readyState", "get").mockReturnValue(WebSocket.OPEN);
  const authority = vi.spyOn(runtimeConnections, "authorityForRuntime").mockReturnValue(null);
  return {
    ws,
    readyState,
    authority,
    nativeDate,
    advance: async (ms: number) => {
      now += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
    restore: () => {
      dateNow.mockRestore();
      authority.mockRestore();
      readyState.mockRestore();
      vi.useRealTimers();
    },
  };
}

describe("runtime admission wait", () => {
  it("waits past 1000ms for its exact session without replacing Date", async () => {
    const clock = isolatedAdmissionWait();
    try {
      let settled = false;
      const waiting = clock.ws.waitForAdmission().then(() => {
        settled = true;
      });
      const outcome = waiting.catch((error: Error) => error);
      await clock.advance(1001);
      expect(settled).toBe(false);
      expect(Date).toBe(clock.nativeDate);
      clock.authority.mockReturnValue(
        sessionAuthority("isolated-admission-runtime", "other-session", 7),
      );
      await clock.advance(20);
      expect(settled).toBe(false);
      clock.authority.mockReturnValue(
        sessionAuthority("isolated-admission-runtime", TEST_CONNECTION_ID, 7),
      );
      await clock.advance(20);
      expect(await outcome).toBeUndefined();
      expect(settled).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(clock.ws.listenerCount("close")).toBe(0);
      expect(clock.ws.listenerCount("error")).toBe(0);
    } finally {
      clock.restore();
    }
  });

  it("retains a 10000ms guard for a session that never installs", async () => {
    const clock = isolatedAdmissionWait();
    try {
      const outcome = clock.ws.waitForAdmission().catch((error: Error) => error);
      await clock.advance(10_000);
      expect(await outcome).toMatchObject({
        message: "Runtime proof did not install its exact session",
      });
      expect(vi.getTimerCount()).toBe(0);
      expect(clock.ws.listenerCount("close")).toBe(0);
      expect(clock.ws.listenerCount("error")).toBe(0);
    } finally {
      clock.restore();
    }
  });

  it.each(["close", "error", "already-closed"] as const)(
    "reports %s without leaving a poll",
    async (failure) => {
      const clock = isolatedAdmissionWait();
      try {
        if (failure === "already-closed") {
          clock.ws.emit("close", 1008, Buffer.from("admission_failed"));
          clock.readyState.mockReturnValue(WebSocket.CLOSED);
        }
        const outcome = clock.ws.waitForAdmission().catch((error: Error) => error);
        if (failure === "close") clock.ws.emit("close", 1008, Buffer.from("admission_failed"));
        if (failure === "error") clock.ws.emit("error", new Error("fixture transport failed"));
        await clock.advance(20);
        expect(await outcome).toMatchObject({
          message:
            failure === "error"
              ? "Runtime admission socket error: fixture transport failed"
              : "Runtime admission socket closed (1008): admission_failed",
        });
        expect(vi.getTimerCount()).toBe(0);
        expect(clock.ws.listenerCount("close")).toBe(0);
        expect(clock.ws.listenerCount("error")).toBe(0);
      } finally {
        clock.restore();
      }
    },
  );
});

describe("pre-plan file-change nudge", () => {
  it("nudges without interrupting on a dirty tree during initial planning", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    const { port } = server;
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "planning",
        requirePlanApproval: true,
      });

      const { ws: conn, sentCommands } = await connectAndHandshake(port, runtimeId, apiKey);
      ws = conn;
      sentCommands.length = 0; // clear handshake-phase commands

      await sendWorktreeChanged(ws, workerAgentId, true);
      const agentCommandsOf = (type: string) =>
        sentCommands.filter(
          (c) => c.command.agentId === String(workerAgentId) && c.command.type === type,
        );
      const sendInputCmds = agentCommandsOf("SendInput");

      expect(sendInputCmds).toHaveLength(1);
      expect(sendInputCmds[0]?.command.text).toBe(formatPrePlanChangesNudge());
      // Queued input only: the agent picks it up between tool calls.
      expect(agentCommandsOf("InterruptAgent")).toHaveLength(0);
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker?.systemInputCount).toBe(1);
      const journalled = await db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.eventType, "SystemInput"));
      expect(
        journalled.filter(
          (row) => (row.payload as { kind?: string }).kind === "pre_plan_changes_nudge",
        ),
      ).toHaveLength(1);
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });

  it("nudges again on every dirty signal", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    const { port } = server;
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "planning",
        requirePlanApproval: true,
      });

      const { ws: conn, sentCommands } = await connectAndHandshake(port, runtimeId, apiKey);
      ws = conn;
      sentCommands.length = 0;

      const commandTypes = () =>
        prePlanNudgeCommands(sentCommands, workerAgentId).map(({ command }) => command.type);

      // First dirty signal nudges.
      await sendWorktreeChanged(ws, workerAgentId, true);
      expect(commandTypes()).toEqual(["SendInput"]);

      // Second dirty signal — DB re-queried, task still planning, still nudges
      await sendWorktreeChanged(ws, workerAgentId, true);
      expect(commandTypes()).toEqual(["SendInput", "SendInput"]);
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker?.systemInputCount).toBe(2);
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });

  it("does NOT send nudge when dirty=false", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    const { port } = server;
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "planning",
        requirePlanApproval: true,
      });

      const { ws: conn, sentCommands } = await connectAndHandshake(port, runtimeId, apiKey);
      ws = conn;
      sentCommands.length = 0;

      await sendWorktreeChanged(ws, workerAgentId, false);

      expect(prePlanNudgeCommands(sentCommands, workerAgentId)).toHaveLength(0);
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });

  it("does NOT send nudge when requirePlanApproval=false, validation or not", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    const { port } = server;
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      // Validation on and approval off still means no nudge: plan submission is
      // what opens a validation round, so validation is not a pre-plan gate.
      const { workerAgentId } = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "planning",
        requirePlanApproval: false,
        validationEffort: "light",
      });

      const { ws: conn, sentCommands } = await connectAndHandshake(port, runtimeId, apiKey);
      ws = conn;
      sentCommands.length = 0;

      await sendWorktreeChanged(ws, workerAgentId, true);

      expect(prePlanNudgeCommands(sentCommands, workerAgentId)).toHaveLength(0);
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });

  it("does NOT send nudge when taskStatus=running (plan already approved)", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    const { port } = server;
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const { workerAgentId } = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "running",
        requirePlanApproval: true,
      });

      const { ws: conn, sentCommands } = await connectAndHandshake(port, runtimeId, apiKey);
      ws = conn;
      sentCommands.length = 0;

      await sendWorktreeChanged(ws, workerAgentId, true);

      expect(prePlanNudgeCommands(sentCommands, workerAgentId)).toHaveLength(0);
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });

  it("sends the nudge once, without an interrupt, when approval lands mid-send", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    const { port } = server;
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const scaffold = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const { workerAgentId, taskId } = scaffold;
      await installExactCurrentPlanSnapshot(db, {
        taskId,
        planId: ulid(),
        content: "# Pre-plan nudge fixture",
      });

      // Approve while the nudge's SendInput is still awaiting its ACK. Nothing
      // may follow it that would cut the execution turn the approval starts.
      let approved = false;
      const { ws: conn, sentCommands } = await connectAndHandshake(
        port,
        runtimeId,
        apiKey,
        async (captured) => {
          if (approved) return;
          if (captured.command.type !== "SendInput") return;
          if (captured.command.agentId !== String(workerAgentId)) return;
          approved = true;
          await planApprovalCaller(db, scaffold).approvePlan({
            projectId: scaffold.projectId,
            taskId,
            ...(await actionCredentials(db, taskId, "approve_plan")),
          });
        },
      );
      ws = conn;
      sentCommands.length = 0;

      await sendWorktreeChanged(ws, workerAgentId, true);

      expect((await resolveTaskState(db, taskId))?.phase).toBe("execute");
      const agentCommands = sentCommands.filter((c) => c.command.agentId === String(workerAgentId));
      expect(agentCommands.filter((c) => c.command.type === "SendInput")).toHaveLength(1);
      expect(agentCommands.filter((c) => c.command.type === "InterruptAgent")).toHaveLength(0);
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });

  it("sends the nudge once, without an interrupt, when the gate is switched off mid-send", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    const { port } = server;
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const scaffold = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const { workerAgentId, taskId } = scaffold;

      // `setRequirePlanApproval` moves the flag without moving the task out of
      // `plan`. The nudge already went out; nothing may follow it.
      let toggled = false;
      const { ws: conn, sentCommands } = await connectAndHandshake(
        port,
        runtimeId,
        apiKey,
        async (captured) => {
          if (toggled) return;
          if (captured.command.type !== "SendInput") return;
          if (captured.command.agentId !== String(workerAgentId)) return;
          toggled = true;
          await planApprovalCaller(db, scaffold).setRequirePlanApproval({
            projectId: scaffold.projectId,
            taskId,
            requirePlanApproval: false,
          });
        },
      );
      ws = conn;
      sentCommands.length = 0;

      await sendWorktreeChanged(ws, workerAgentId, true);

      const agentCommands = sentCommands.filter((c) => c.command.agentId === String(workerAgentId));
      expect(agentCommands.filter((c) => c.command.type === "SendInput")).toHaveLength(1);
      expect(agentCommands.filter((c) => c.command.type === "InterruptAgent")).toHaveLength(0);
      // The input went out, so the transcript still owes its row.
      const journalled = await db
        .select({ payload: events.payload })
        .from(events)
        .where(eq(events.eventType, "SystemInput"));
      expect(
        journalled.filter(
          (row) => (row.payload as { kind?: string }).kind === "pre_plan_changes_nudge",
        ),
      ).toHaveLength(1);
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });

  it("preserves dirty work and budget through a follow-up's first Plan request", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const scaffold = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "running",
        requirePlanApproval: true,
      });
      const { taskId, workerAgentId } = scaffold;
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, taskId));
      const completed = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId,
          dedupeKey: ulid(),
          previousLifecycleEventId: state?.lastLifecycleEventId ?? null,
          source: "user",
          payload: { type: "TaskCompleted", cycle: 1, cause: "user" },
        }),
      );
      const reopened = await db.transaction((tx) =>
        appendAndProjectTaskLifecycle(tx, {
          taskId,
          dedupeKey: ulid(),
          previousLifecycleEventId: completed.event.id,
          source: "user",
          payload: { type: "TaskReopened", cycle: 2, previousCycle: 1 },
        }),
      );
      expect(reopened.applied).toBe(true);
      await db.insert(taskFollowupCycleOwners).values({
        taskId,
        cycle: 2,
        reopenedEventId: reopened.event.id,
        agentId: scaffold.coordinator.id,
        executionGeneration: 0,
        branchName: "followup",
        closedEventId: completed.event.id,
      });
      const { ws, sentCommands } = await connectAndHandshake(server.port, runtimeId, apiKey);
      await sendWorktreeChanged(ws, workerAgentId, true);
      await planApprovalCaller(db, scaffold).requestReplanning({
        projectId: scaffold.projectId,
        taskId,
        instructions: "Keep the follow-up edits",
        expectedCycle: 2,
        ...(await actionCredentials(db, taskId, "request_followup_planning")),
      });
      sentCommands.length = 0;
      await sendWorktreeChanged(ws, workerAgentId, true);
      expect(prePlanNudgeCommands(sentCommands, workerAgentId)).toHaveLength(0);
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      expect(worker?.systemInputCount).toBe(0);
      const journal = await db.select().from(events).where(eq(events.taskId, taskId));
      expect(journal.filter((e) => e.eventType === "TaskReplanningRequested")).toHaveLength(0);
      expect(
        journal.filter(
          (e) => e.payload.type === "SystemInput" && e.payload.kind === "pre_plan_changes_nudge",
        ),
      ).toHaveLength(0);
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });

  it("nudges before approval, then goes quiet through approval and a return to planning", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    const { port } = server;
    let ws: WebSocket | null = null;
    try {
      const accountId = crypto.randomUUID();
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: accountId,
      });
      const scaffold = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const { workerAgentId, taskId } = scaffold;
      await installExactCurrentPlanSnapshot(db, {
        taskId,
        planId: ulid(),
        content: "# Pre-plan nudge fixture",
      });

      const { ws: conn, sentCommands } = await connectAndHandshake(port, runtimeId, apiKey);
      ws = conn;
      sentCommands.length = 0;

      await sendWorktreeChanged(ws, workerAgentId, true);
      expect(
        prePlanNudgeCommands(sentCommands, workerAgentId).map(({ command }) => command.type),
      ).toEqual(["SendInput"]);

      sentCommands.length = 0;

      await planApprovalCaller(db, scaffold).approvePlan({
        projectId: scaffold.projectId,
        taskId,
        ...(await actionCredentials(db, taskId, "approve_plan")),
      });
      expect((await resolveTaskState(db, taskId))?.phase).toBe("execute");
      sentCommands.length = 0;

      // Dirty signal after approval — nudge must NOT fire
      await sendWorktreeChanged(ws, workerAgentId, true);

      expect(prePlanNudgeCommands(sentCommands, workerAgentId)).toHaveLength(0);
      await planApprovalCaller(db, scaffold).requestReplanning({
        projectId: scaffold.projectId,
        taskId,
        instructions: "Keep useful work",
        ...(await actionCredentials(db, taskId, "request_replanning")),
      });
      sentCommands.length = 0;
      await sendWorktreeChanged(ws, workerAgentId, true);
      expect(prePlanNudgeCommands(sentCommands, workerAgentId)).toHaveLength(0);
      const [worker] = await db.select().from(agents).where(eq(agents.id, workerAgentId));
      // The one nudge from before approval. Neither the execute phase nor the
      // return to planning spends any further budget.
      expect(worker?.systemInputCount).toBe(1);
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });
});

describe("pre-plan runtime fixture lifetime", () => {
  it("waits for a held admission proof before marking the exact durable session ready", async () => {
    const { db, pglite } = await createTestDatabase();
    const entered = deferred();
    const release = deferred();
    const server = await startPrePlanServer(db, {
      observeAdmissionProof: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const { workerAgentId } = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      let connected = false;
      const connecting = connectAndHandshake(server.port, runtimeId, apiKey).then((connection) => {
        connected = true;
        return connection;
      });
      void connecting.catch(() => undefined);
      await entered.promise;
      expect(connected).toBe(false);
      expect(authorityForRuntime(runtimeId)).toBeNull();
      expect(localReadySessions().filter((session) => session.runtimeId === runtimeId)).toEqual([]);
      release.resolve();
      const { ws, sentCommands } = await connecting;
      const authority = authorityForRuntime(runtimeId);
      const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
      expect(runtime).toMatchObject({
        activeConnectionId: TEST_CONNECTION_ID,
        activeConnectionSeq: authority?.activeConnectionSeq,
      });
      expect(localReadySessions()).toContainEqual({
        runtimeId,
        connectionId: TEST_CONNECTION_ID,
        activeConnectionSeq: authority?.activeConnectionSeq,
      });
      await sendWorktreeChanged(ws, workerAgentId, true);
      expect(
        prePlanNudgeCommands(sentCommands, workerAgentId).map(({ command }) => command.type),
      ).toEqual(["SendInput"]);
    } finally {
      release.resolve();
      await disposeRuntimeTest(server, pglite);
    }
  });

  it("reports an admission close and disposes a client before connect returns", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db, {
      observeAdmissionProof: (_proof, _pending, ctx) => {
        ctx.ws.close(1008, "fixture_admission_refused");
      },
    });
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      await expect(connectAndHandshake(server.port, runtimeId, apiKey)).rejects.toThrow(
        "Runtime admission socket closed (1008): fixture_admission_refused",
      );
      expect(ownedConnections.size).toBe(1);
      expect(authorityForRuntime(runtimeId)).toBeNull();
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
    expect(ownedConnections.size).toBe(0);
  });

  it("keeps database disposal pending until observed socket cleanup finishes", async () => {
    const { db, pglite } = await createTestDatabase();
    const entered = deferred();
    const release = deferred();
    const joining = deferred();
    const server = await startPrePlanServer(db, {
      beforeSocketClosed: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    const close = server.close;
    vi.spyOn(server, "close").mockImplementation(() => {
      joining.resolve();
      return close();
    });
    const destroy = vi.spyOn(dbHelpers, "destroyTestDatabase");
    let disposal: Promise<void> | undefined;
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const { ws } = await connectAndHandshake(server.port, runtimeId, apiKey);
      await closeWs(ws);
      await entered.promise;
      disposal = disposeRuntimeTest(server, pglite);
      expect(
        await Promise.race([
          disposal.then(() => "released"),
          joining.promise.then(() => "joining"),
        ]),
      ).toBe("joining");
      expect(destroy).not.toHaveBeenCalled();
      release.resolve();
      await disposal;
      expect(destroy).toHaveBeenCalledExactlyOnceWith(pglite);
    } finally {
      release.resolve();
      try {
        await (disposal ?? disposeRuntimeTest(server, pglite));
      } finally {
        await server.idle();
        vi.restoreAllMocks();
      }
    }
  });

  it("joins and reports a failed beforeAck mutation after acknowledging the command", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startPrePlanServer(db);
    const failure = new Error("fixture approval mutation failed");
    try {
      const { runtimeId, apiKey } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      const { workerAgentId } = await scaffoldPrePlanTask(db, runtimeId, {
        taskStatus: "planning",
        requirePlanApproval: true,
      });
      const { ws } = await connectAndHandshake(server.port, runtimeId, apiKey, (captured) =>
        captured.command.type === "SendInput" ? Promise.reject(failure) : Promise.resolve(),
      );
      await expect(sendWorktreeChanged(ws, workerAgentId, true)).rejects.toMatchObject({
        message: "Runtime command callback failed",
        errors: [failure],
      });
    } finally {
      await disposeRuntimeTest(server, pglite);
    }
  });
});
