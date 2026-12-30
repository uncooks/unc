import { TaskLocalRuntimeProcessingError } from "@/server/runtime/task-local-processing-error";
import { runtimeSignalRejections, taskStates } from "@/server/db/schema";
import { runtimeWebSocketDeps } from "@/server/runtime/signals";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { ulid } from "ulid";
import * as dispatchCollection from "@/server/scheduler/dispatch-collection";
import * as userSignals from "@/server/engine/user-signals";
import { getColumns } from "drizzle-orm";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { advanceRuntimeSignalPrefix } from "@/server/runtime/state-stream-order";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFile } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import {
  agents,
  artifacts,
  events,
  runtimeSignalReceipts,
  runtimes,
  tasks,
  taskEffects,
  schedulerWakeups,
  accountIntegrations,
  accountIntegrationProjects,
  mcpConfigDeliveries,
} from "@/server/db/schema";
import { LifecycleDuplicateError } from "@/server/lifecycle/projector";
import { loadAgentMcpConfig } from "@/server/engine/mcp-servers";
import { fanOutMcpConfig } from "@/server/mcp/live-config";
import {
  handleRuntimeSignal,
  permanentRuntimeSignalRejection,
  RuntimeSignalReceiptIdentityConflictError,
} from "@/server/runtime/signals";
import { runtimeSignalReceiptIdentity } from "@/server/runtime/signal-receipt-identity";
import {
  RUNTIME_SIGNAL_PROJECTION_STREAM,
  isEphemeralRuntimeTelemetrySignal,
  signalEnvelopeSchema,
  runtimeSignalSchema,
  type RuntimeSignal,
} from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { testSignalContext } from "../helpers/runtime-signal";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { useFakeContentionClock } from "../helpers/contention-clock";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";

type SignalEnvelope = ReturnType<typeof signalEnvelopeSchema.parse>;

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  return {
    ...actual,
    isRuntimeConnected: vi.fn(() => false),
    runtimeHasCapability: vi.fn(() => true),
  };
});

const databases: Awaited<ReturnType<typeof createTestDatabase>>[] = [];

afterEach(async () => {
  await Promise.all(databases.splice(0).map(({ pglite }) => destroyTestDatabase(pglite)));
});

async function setup() {
  const testDb = await createTestDatabase();
  databases.push(testDb);
  const scaffold = await scaffoldTask(testDb.db, {
    withWorker: false,
    taskStatus: "running",
    coordinatorState: "unknown",
    taskSlug: `signal-receipt-${crypto.randomUUID().slice(0, 8)}`,
  });
  const { runtimeId } = await createTestRuntime(testDb.db, {
    accountId: scaffold.accountId,
  });
  const connectionId = crypto.randomUUID();
  const streamEpoch = crypto.randomUUID();
  await testDb.db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(testDb.db, runtimeId, { epoch: streamEpoch, sequence: 0 });
  await testDb.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, scaffold.taskId));
  await testDb.db.update(agents).set({ runtimeId }).where(eq(agents.id, scaffold.coordinator.id));
  const authority = sessionAuthority(runtimeId, connectionId, 1);
  const signalId = crypto.randomUUID();
  const spawnIncarnationId = crypto.randomUUID();
  const turnEpoch = 4;
  await testDb.db
    .update(agents)
    .set({ turnIncarnationId: spawnIncarnationId, turnEpoch })
    .where(eq(agents.id, scaffold.coordinator.id));
  await seedAgentLifecycleProjection(testDb.db, scaffold.coordinator.id);
  return {
    db: testDb.db,
    pglite: testDb.pglite,
    scaffold,
    runtimeId,
    streamEpoch,
    signalId,
    spawnIncarnationId,
    turnEpoch,
    ctx: testSignalContext({
      runtimeId,
      connectionId,
      signalId,
      sessionAuthority: authority,
      isSessionAuthoritative: () => true,
    }),
  };
}

describe("durable runtime signal receipts", () => {
  it("hashes semantic JSON canonically while distinguishing changed payloads", () => {
    const left = { type: "AuthComplete", adapterType: "claude" } as const;
    const reordered = { adapterType: "claude", type: "AuthComplete" } as const;
    const changed = { type: "AuthComplete", adapterType: "codex" } as const;

    expect(runtimeSignalReceiptIdentity(left).payloadHash).toBe(
      runtimeSignalReceiptIdentity(reordered).payloadHash,
    );
    expect(runtimeSignalReceiptIdentity(left).payloadHash).not.toBe(
      runtimeSignalReceiptIdentity(changed).payloadHash,
    );
  });

  it("reconciles revoked MCP credentials after a spawn configuration waits for its PID", async () => {
    const { db, scaffold, runtimeId, streamEpoch, spawnIncarnationId, ctx } = await setup();
    const integrationId = crypto.randomUUID();
    await db.insert(accountIntegrations).values({
      id: integrationId,
      accountId: scaffold.accountId,
      provider: "mcp",
      mcpTransport: "http",
      accessMode: "selected_projects",
      displayName: "clone-race",
      alias: "clone-race",
      url: "https://example.com/mcp",
      authType: "none",
    });
    await db.insert(accountIntegrationProjects).values({
      accountId: scaffold.accountId,
      accountIntegrationId: integrationId,
      projectId: scaffold.projectId,
    });
    await db.update(agents).set({ pid: null }).where(eq(agents.id, scaffold.coordinator.id));
    const spawnConfig = await loadAgentMcpConfig(db, scaffold.coordinator.id);
    expect(spawnConfig.servers["clone-race"]?.integrationId).toBe(integrationId);
    await db
      .delete(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.accountIntegrationId, integrationId));
    await fanOutMcpConfig(db, { accountId: scaffold.accountId });
    expect(
      await db
        .select()
        .from(mcpConfigDeliveries)
        .where(eq(mcpConfigDeliveries.agentId, scaffold.coordinator.id)),
    ).toEqual([]);
    await handleRuntimeSignal(
      {
        type: "AgentSpawned",
        streamEpoch,
        stateSequence: 1,
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId,
        pid: 1234,
        worktreePath: "/tmp/mcp-clone",
      },
      ctx,
    );
    const [delivery] = await db
      .select()
      .from(mcpConfigDeliveries)
      .where(eq(mcpConfigDeliveries.agentId, scaffold.coordinator.id));
    expect(delivery).toMatchObject({
      runtimeId,
      executionGeneration: 0,
      spawnIncarnationId,
      servers: {},
    });
    expect(delivery?.dueAt).not.toBeNull();
    expect(delivery?.revision).toBeGreaterThan(spawnConfig.mcpConfigRevision);
  });

  it("replays an ordered AgentSpawned receipt without duplicating owner, projection, event, or high-water", async () => {
    const { db, scaffold, runtimeId, streamEpoch, signalId, spawnIncarnationId, ctx } =
      await setup();
    const signal = {
      type: "AgentSpawned" as const,
      streamEpoch,
      stateSequence: 1,
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId,
      pid: 1234,
      worktreePath: "/tmp/receipt",
    };
    const [beforeTask] = await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));

    await handleRuntimeSignal(signal, ctx);
    const [afterFirst] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    await handleRuntimeSignal(signal, ctx);

    const [afterReplay] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    const signalEvents = await db
      .select()
      .from(events)
      .where(
        and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "AgentLifecycleSpawned")),
      );
    const receipts = await db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    const [runtime] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtimeId));

    expect(afterReplay).toEqual(afterFirst);
    expect(afterReplay).toMatchObject({
      pid: 1234,
      worktreePath: "/tmp/receipt",
      turnEpoch: 4,
      runtimeStreamEpoch: streamEpoch,
      runtimeStreamSequence: 1,
    });
    expect(signalEvents).toHaveLength(1);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.result).toBe("completed");
    expect(runtime?.sequence).toBe(0);
    if (!ctx.sessionAuthority) throw new Error("Fixture has no session authority");
    await advanceRuntimeSignalPrefix(db, ctx.sessionAuthority, streamEpoch, 1);
    const [advanced] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtimeId));
    expect(advanced?.sequence).toBe(1);
    const [afterTask] = await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId));
    expect(afterTask?.cardChangeSeq).toBeGreaterThan(beforeTask?.cardChangeSeq ?? 0);

    await expect(
      handleRuntimeSignal({ ...signal, stateSequence: 2, pid: 9999 }, ctx),
    ).rejects.toBeInstanceOf(RuntimeSignalReceiptIdentityConflictError);
    await expect(
      handleRuntimeSignal({ ...signal, streamEpoch: crypto.randomUUID() }, ctx),
    ).rejects.toBeInstanceOf(RuntimeSignalReceiptIdentityConflictError);
    const [afterCollision] = await db
      .select({
        ...getColumns(runtimes),
        epoch: runtimeStateStreamCursors.epoch,
        sequence: runtimeStateStreamCursors.sequence,
      })
      .from(runtimes)
      .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
      .where(eq(runtimes.id, runtimeId));
    expect(afterCollision?.sequence).toBe(1);
  });

  it("clears resource usage on a new PID and on exit, but keeps it on same-PID confirmation", async () => {
    const { db, scaffold, streamEpoch, spawnIncarnationId, turnEpoch, ctx } = await setup();
    const id = scaffold.coordinator.id;
    const owner = { agentId: String(id), streamEpoch, executionGeneration: 0, spawnIncarnationId };
    const send = (signal: RuntimeSignal) =>
      handleRuntimeSignal(signal, { ...ctx, signalId: crypto.randomUUID() });
    const row = async () => (await db.select().from(agents).where(eq(agents.id, id)))[0];
    const spawn = {
      ...owner,
      type: "AgentSpawned",
      stateSequence: 1,
      pid: 1234,
      worktreePath: "/tmp/receipt",
    } as const;
    expect(await send(spawn)).toMatchObject({ ack: "completed" });
    expect(
      await send({
        ...owner,
        turnEpoch,
        type: "AgentStateChanged",
        stateSequence: 2,
        state: { newState: "working" },
        rssBytes: 100,
      }),
    ).toMatchObject({ ack: "completed" });
    expect(await row()).toMatchObject({ resourceUsage: { rssBytes: 100, cpuPercent: null } });
    expect(await send({ ...spawn, stateSequence: 3 })).toMatchObject({ ack: "completed" });
    expect(await row()).toMatchObject({
      pid: 1234,
      resourceUsage: { rssBytes: 100, cpuPercent: null },
    });
    expect(await send({ ...spawn, stateSequence: 4, pid: 4321 })).toMatchObject({
      ack: "completed",
    });
    expect(await row()).toMatchObject({ pid: 4321, resourceUsage: null });
    await db
      .update(agents)
      .set({ resourceUsage: { rssBytes: 200, cpuPercent: 0 } })
      .where(eq(agents.id, id));
    expect(
      await send({
        ...owner,
        type: "AgentExited",
        stateSequence: 5,
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      }),
    ).toMatchObject({ ack: "completed" });
    expect(await row()).toMatchObject({ pid: null, resourceUsage: null });
  });

  it.each([
    ["working", { newState: "working" }],
    ["idle", { newState: "idle" }],
    ["errored", { newState: "errored", errorType: "overloaded" }],
  ] as const)(
    "treats a marked %s state as only a sample, even from a past turn",
    async (state, reported) => {
      const { db, scaffold, runtimeId, streamEpoch, spawnIncarnationId, turnEpoch, ctx } =
        await setup();
      const agentId = scaffold.coordinator.id;
      const agentWhere = eq(agents.id, agentId);
      const taskWhere = eq(tasks.id, scaffold.taskId);
      await db.update(agents).set({ pid: 1234, state }).where(agentWhere);
      await seedAgentLifecycleProjection(db, agentId);
      const row = async () => (await db.select().from(agents).where(agentWhere))[0];
      const task = async () => (await db.select().from(tasks).where(taskWhere))[0];
      const journal = () => db.select().from(events).where(eq(events.taskId, scaffold.taskId));
      const before = await row();
      const beforeTask = await task();
      const beforeEvents = await journal();
      const beforeEffects = await db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, scaffold.taskId));
      const beforeWakeups = await db.select().from(schedulerWakeups);
      const signal = {
        type: "AgentStateChanged",
        agentId: String(agentId),
        state: reported,
        streamEpoch,
        stateSequence: 1,
        executionGeneration: 0,
        spawnIncarnationId,
        turnEpoch: turnEpoch - 1,
        resourceRefresh: true,
        rssBytes: 0,
        cpuPercent: 0,
      } as const;
      expect(await handleRuntimeSignal(signal, ctx)).toMatchObject({ ack: "completed" });
      expect(await row()).toEqual({
        ...before,
        resourceUsage: { rssBytes: 0, cpuPercent: 0 },
        runtimeStreamEpoch: streamEpoch,
        runtimeStreamSequence: 1,
      });
      const after = await task();
      expect(after?.updatedAt).toEqual(beforeTask?.updatedAt);
      expect(await journal()).toEqual(beforeEvents);
      expect(
        await db.select().from(taskEffects).where(eq(taskEffects.taskId, scaffold.taskId)),
      ).toEqual(beforeEffects);
      expect(await db.select().from(schedulerWakeups)).toEqual(beforeWakeups);
      expect(await handleRuntimeSignal(signal, ctx)).toMatchObject({ ack: "replayed" });
      const [receipt] = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.signalId, ctx.signalId),
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
          ),
        );
      expect(receipt).toMatchObject({ result: "completed", stateSequence: 1 });
      for (const [sequence, change] of [
        [2, { executionGeneration: 1 }],
        [3, { spawnIncarnationId: crypto.randomUUID() }],
      ] as const) {
        expect(
          await handleRuntimeSignal(
            { ...signal, ...change, stateSequence: sequence, rssBytes: 9 },
            {
              ...ctx,
              signalId: crypto.randomUUID(),
            },
          ),
        ).toMatchObject({ ack: "completed" });
      }
      expect(await row()).toMatchObject({
        resourceUsage: { rssBytes: 0, cpuPercent: 0 },
        runtimeStreamSequence: 1,
      });
      await db.update(agents).set({ pid: null, resourceUsage: null }).where(agentWhere);
      expect(
        await handleRuntimeSignal(
          { ...signal, stateSequence: 4, rssBytes: 99 },
          {
            ...ctx,
            signalId: crypto.randomUUID(),
          },
        ),
      ).toMatchObject({ ack: "completed" });
      expect(await row()).toMatchObject({ resourceUsage: null, runtimeStreamSequence: 1 });
    },
  );

  it("rolls back a refresh sample and its watermark with the receipt", async () => {
    const { db, scaffold, streamEpoch, spawnIncarnationId, turnEpoch, ctx } = await setup();
    const whereAgent = eq(agents.id, scaffold.coordinator.id);
    await db.update(agents).set({ pid: 1234 }).where(whereAgent);
    const signal = {
      type: "AgentStateChanged",
      streamEpoch,
      stateSequence: 1,
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId,
      turnEpoch,
      state: { newState: "idle" },
      resourceRefresh: true,
      rssBytes: 128,
    } as const;
    const transaction = db.transaction.bind(db);
    const failed = vi.spyOn(db, "transaction").mockImplementationOnce((run, config) =>
      transaction(async (tx) => {
        await run(tx);
        const [row] = await tx.select().from(agents).where(whereAgent);
        expect(row).toMatchObject({
          resourceUsage: { rssBytes: 128, cpuPercent: null },
          runtimeStreamSequence: 1,
        });
        throw new Error("force receipt rollback");
      }, config),
    );
    try {
      await expect(handleRuntimeSignal(signal, ctx)).rejects.toThrow("force receipt rollback");
    } finally {
      failed.mockRestore();
    }
    const [row] = await db.select().from(agents).where(whereAgent);
    expect(row).toMatchObject({ resourceUsage: null, runtimeStreamSequence: null });
    expect(
      await db
        .select()
        .from(runtimeSignalReceipts)
        .where(eq(runtimeSignalReceipts.signalId, ctx.signalId)),
    ).toHaveLength(0);
    expect(await handleRuntimeSignal(signal, ctx)).toMatchObject({ ack: "completed" });
  });

  it.each([
    ["starting", "working"],
    ["working", "working"],
    ["idle", "idle"],
    ["memory_update", "dreaming"],
    ["unknown", "unknown"],
    ["errored", "errored"],
  ] as const)(
    "commits and deduplicates ordered AgentStateChanged(%s)",
    async (wireState, expectedState) => {
      const { db, scaffold, runtimeId, streamEpoch, signalId, spawnIncarnationId, turnEpoch, ctx } =
        await setup();
      const state =
        wireState === "errored"
          ? ({ newState: wireState, errorType: "test_error" } as const)
          : ({ newState: wireState } as const);
      const signal = {
        type: "AgentStateChanged" as const,
        streamEpoch,
        stateSequence: 1,
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId,
        turnEpoch,
        state,
      };

      const first = await handleRuntimeSignal(signal, { ...ctx, deferReceiptEffects: true });
      expect(first.ackAt).toBe(
        wireState === "working" || wireState === "starting" ? "commit" : "effects",
      );
      await first.effects?.();
      await handleRuntimeSignal(signal, ctx);

      const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
      const stateEvents = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, scaffold.taskId),
            eq(events.eventType, "AgentLifecycleStateChanged"),
            eq(events.source, "runtime"),
          ),
        );
      const receipts = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
          ),
        );
      const [runtime] = await db
        .select({
          ...getColumns(runtimes),
          epoch: runtimeStateStreamCursors.epoch,
          sequence: runtimeStateStreamCursors.sequence,
        })
        .from(runtimes)
        .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
        .where(eq(runtimes.id, runtimeId));
      expect(agent?.state).toBe(expectedState);
      expect(agent).toMatchObject({ runtimeStreamEpoch: streamEpoch, runtimeStreamSequence: 1 });
      expect(stateEvents).toHaveLength(1);
      expect(receipts).toHaveLength(1);
      expect(runtime?.sequence).toBe(0);
    },
  );

  it.each(["SpawnFailed", "AgentExited"] as const)(
    "commits and deduplicates ordered %s",
    async (type) => {
      const { db, scaffold, runtimeId, streamEpoch, signalId, spawnIncarnationId, ctx } =
        await setup();
      const common = {
        streamEpoch,
        stateSequence: 1,
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId,
      };
      const signal =
        type === "SpawnFailed"
          ? ({ type, ...common, error: "test spawn failure" } as const)
          : ({
              type,
              ...common,
              exitCode: 0,
              signal: null,
              exitReason: "stopped" as const,
            } as const);

      await handleRuntimeSignal(signal, ctx);
      await handleRuntimeSignal(signal, ctx);

      const matchingEvents = await db
        .select()
        .from(events)
        .where(
          and(
            eq(events.taskId, scaffold.taskId),
            eq(
              events.eventType,
              type === "SpawnFailed" ? "AgentLifecycleSpawnFailed" : "AgentLifecycleExited",
            ),
          ),
        );
      const receipts = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
          ),
        );
      const [runtime] = await db
        .select({
          ...getColumns(runtimes),
          epoch: runtimeStateStreamCursors.epoch,
          sequence: runtimeStateStreamCursors.sequence,
        })
        .from(runtimes)
        .leftJoin(runtimeStateStreamCursors, eq(runtimeStateStreamCursors.runtimeId, runtimes.id))
        .where(eq(runtimes.id, runtimeId));
      expect(matchingEvents).toHaveLength(1);
      expect(receipts).toHaveLength(1);
      expect(runtime?.sequence).toBe(0);
    },
  );

  it.each(["AgentStateChanged", "SpawnFailed"] as const)(
    "settles late %s without arming retry after the task closes",
    async (type) => {
      const { db, scaffold, runtimeId, streamEpoch, spawnIncarnationId, turnEpoch, ctx } =
        await setup();
      const agentId = scaffold.coordinator.id;
      const startId = ulid();
      if (type === "SpawnFailed") {
        await db.insert(taskEffects).values({
          id: startId,
          taskId: scaffold.taskId,
          originKey: "late-spawn-after-close",
          effectKind: "runtime_spawn",
          target: String(agentId),
          payload: {},
          state: "leased",
          leaseToken: crypto.randomUUID(),
          leaseExpiresAt: new Date(Date.now() + 60_000),
          attemptState: "dispatched",
          dispatchedAt: new Date(),
          runtimeId,
          agentId: String(agentId),
          executionGeneration: 0,
          spawnIncarnationId,
          originCycle: 1,
        });
      }
      const state = await resolveTaskState(db, scaffold.taskId);
      if (!state) throw new Error("Missing task state");
      const close = await runGuardedTerminalCommand(db, {
        taskId: scaffold.taskId,
        commandId: "close-before-runtime-failure",
        expectedRevision: state.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: {
          type: "close",
          fromPhase: "execute",
          closure: { outcome: "error", cause: "agent_exit" },
        },
        failureReason: "Task closed before teardown",
      });
      expect(close.state.phase).toBe("closed");
      const [before] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(before).toMatchObject({ turnIncarnationId: spawnIncarnationId, stopReason: null });
      if (type === "SpawnFailed") {
        const [start] = await db.select().from(taskEffects).where(eq(taskEffects.id, startId));
        expect(start?.state).toBe("leased");
      }

      const owner = {
        streamEpoch,
        stateSequence: 1,
        agentId: String(agentId),
        executionGeneration: 0,
        spawnIncarnationId,
      };
      const signal: RuntimeSignal =
        type === "SpawnFailed"
          ? { ...owner, type, error: "Temporary network failure", errorClass: "transient" }
          : { ...owner, type, turnEpoch, state: { newState: "errored", errorType: "overloaded" } };
      await handleRuntimeSignal(signal, ctx);

      const [after] = await db.select().from(agents).where(eq(agents.id, agentId));
      expect(after).toMatchObject({
        state: "errored",
        retryNotBefore: null,
        retryReason: null,
        restartAttempts: before?.restartAttempts,
      });
      const [observed] = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, type)));
      expect(observed).toBeDefined();
      if (type === "SpawnFailed") {
        const [start] = await db.select().from(taskEffects).where(eq(taskEffects.id, startId));
        expect(start?.state).toBe("dead");
        const [fact] = await db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, scaffold.taskId),
              eq(events.eventType, "AgentLifecycleSpawnFailed"),
            ),
          );
        expect(fact?.payload).toMatchObject({ spawnIncarnationId });
      }
    },
  );

  it("processes SpawnFailed after the socket-cached parent was deleted", async () => {
    const { db, scaffold, spawnIncarnationId, streamEpoch, ctx } = await setup();
    // The cache was filled while the task had a parent; deleting that parent
    // cleared the child's FK, so only the socket still names it.
    const deletedParentId = crypto.randomUUID();
    await handleRuntimeSignal(
      {
        type: "SpawnFailed",
        streamEpoch,
        stateSequence: 1,
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId,
        error: "spawn failed after parent deletion",
      },
      {
        ...ctx,
        ownerTask: {
          taskId: scaffold.taskId,
          projectId: scaffold.projectId,
          kind: "regular",
          parentTaskId: deletedParentId,
          goalTaskId: null,
        },
      },
    );

    const failures = await db
      .select()
      .from(events)
      .where(
        and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "AgentLifecycleSpawnFailed")),
      );
    expect(failures).toHaveLength(1);
  });

  it("replays a nonordered transcript/usage signal without duplicating its event or accumulation", async () => {
    const { db, scaffold, spawnIncarnationId, turnEpoch, ctx } = await setup();
    const signal = {
      type: "SubagentMessage" as const,
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId,
      turnEpoch,
      subagentId: "receipt-subagent",
      agentType: "Explore",
      description: "durable subagent output",
      tokenUsage: {
        inputTokens: 11,
        outputTokens: 7,
        cacheReadInputTokens: 3,
        cacheCreationInputTokens: 2,
      },
    };

    await handleRuntimeSignal(signal, ctx);
    await handleRuntimeSignal(signal, ctx);

    const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
    const transcript = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "SubagentMessage")));
    expect(transcript).toHaveLength(1);
    expect(agent?.tokenUsage?.subagent).toMatchObject({
      inputTokens: 11,
      outputTokens: 7,
      runs: 1,
    });
  });

  it("rejects signalId reuse with any canonical payload or execution identity change", async () => {
    const { db, scaffold, runtimeId, spawnIncarnationId, turnEpoch, signalId, ctx } = await setup();
    const original = {
      type: "SubagentMessage" as const,
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId,
      turnEpoch,
      subagentId: "collision",
      agentType: "Explore",
      description: "original",
    };
    await handleRuntimeSignal(original, ctx);

    for (const collision of [
      { ...original, description: "changed payload" },
      { ...original, executionGeneration: 1 },
      { ...original, spawnIncarnationId: crypto.randomUUID() },
      { ...original, turnEpoch: turnEpoch + 1 },
      { type: "AuthComplete" as const, adapterType: "claude" as const },
    ]) {
      await expect(handleRuntimeSignal(collision, ctx)).rejects.toBeInstanceOf(
        RuntimeSignalReceiptIdentityConflictError,
      );
    }

    const transcript = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "SubagentMessage")));
    const [receipt] = await db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    expect(transcript).toHaveLength(1);
    expect(receipt).toMatchObject({
      result: "completed",
      payloadHash: runtimeSignalReceiptIdentity(original).payloadHash,
      executionGeneration: 0,
      spawnIncarnationId,
      turnEpoch,
    });
  });

  it("fences delayed same-generation process and prior-turn signals from replacements", async () => {
    const { db, scaffold, streamEpoch, spawnIncarnationId, turnEpoch, ctx } = await setup();
    const stale = {
      type: "SubagentMessage" as const,
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId,
      turnEpoch,
      subagentId: "stale",
      agentType: "Explore",
      description: "must not land",
    };

    await db
      .update(agents)
      .set({ turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, scaffold.coordinator.id));
    await handleRuntimeSignal(stale, { ...ctx, signalId: crypto.randomUUID() });

    await db
      .update(agents)
      .set({
        state: "idle",
        turnIncarnationId: spawnIncarnationId,
        turnEpoch: turnEpoch + 1,
      })
      .where(eq(agents.id, scaffold.coordinator.id));
    await handleRuntimeSignal(stale, { ...ctx, signalId: crypto.randomUUID() });
    await handleRuntimeSignal(
      {
        type: "AgentStateChanged",
        streamEpoch,
        stateSequence: 1,
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId,
        turnEpoch,
        state: { newState: "working" },
        rssBytes: 42,
      },
      { ...ctx, signalId: crypto.randomUUID() },
    );

    expect(
      await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "SubagentMessage"))),
    ).toHaveLength(0);
    const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
    expect(agent).toMatchObject({ state: "idle", resourceUsage: null });
  });

  it("reclaims a pending nonordered receipt before completing transcript and usage atomically", async () => {
    const { db, scaffold, runtimeId, signalId, spawnIncarnationId, turnEpoch, ctx } = await setup();
    const signal = {
      type: "SubagentMessage",
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId,
      turnEpoch,
      subagentId: "pending-subagent",
      agentType: "Explore",
      description: "reclaimed pending output",
      tokenUsage: {
        inputTokens: 13,
        outputTokens: 5,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    } as const;
    await db.insert(runtimeSignalReceipts).values({
      runtimeId,
      signalId,
      ...runtimeSignalReceiptIdentity(signal),
      result: "pending",
    });
    await handleRuntimeSignal(signal, ctx);
    const [receipt] = await db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    const [agent] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
    const transcript = await db
      .select()
      .from(events)
      .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "SubagentMessage")));
    expect(receipt).toMatchObject({ result: "completed", leaseToken: null });
    expect(receipt?.completedAt).toBeInstanceOf(Date);
    expect(transcript).toHaveLength(1);
    expect(agent?.tokenUsage?.subagent).toMatchObject({
      inputTokens: 13,
      outputTokens: 5,
      runs: 1,
    });
  });

  it.each(["SubagentMessage", "AgentArtifact"] as const)(
    "raises busy for a %s behind a live receipt lease only after the 35 s wait budget",
    async (type) => {
      const { db, scaffold, runtimeId, signalId, spawnIncarnationId, turnEpoch, ctx } =
        await setup();
      // SubagentMessage waits inside the receipt transaction; AgentArtifact
      // waits in committed lease admission before its blob I/O.
      const signal: RuntimeSignal =
        type === "SubagentMessage"
          ? {
              type,
              agentId: String(scaffold.coordinator.id),
              executionGeneration: 0,
              spawnIncarnationId,
              turnEpoch,
              subagentId: "leased-subagent",
              agentType: "Explore",
              description: "held by a live lease",
            }
          : {
              type,
              agentId: String(scaffold.coordinator.id),
              executionGeneration: 0,
              spawnIncarnationId,
              filename: "report.txt",
              presentId: crypto.randomUUID(),
              title: "Leased report",
              contents: "cHJvdG9jb2w=",
              mimeType: "text/plain",
            };
      const leaseToken = crypto.randomUUID();
      await db.insert(runtimeSignalReceipts).values({
        runtimeId,
        signalId,
        ...runtimeSignalReceiptIdentity(signal),
        result: "leased",
        leaseToken,
        leaseExpiresAt: new Date(Date.now() + 3_600_000),
      });
      const clock = useFakeContentionClock();
      try {
        await expect(handleRuntimeSignal(signal, ctx)).rejects.toBeInstanceOf(
          LockContentionBusyError,
        );
        expect(clock.elapsed()).toBe(35_000);
      } finally {
        clock.restore();
      }
      const [receipt] = await db
        .select()
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
          ),
        );
      expect(receipt).toMatchObject({ result: "leased", leaseToken });
      expect(
        await db.select().from(artifacts).where(eq(artifacts.taskId, scaffold.taskId)),
      ).toEqual([]);
    },
  );

  it("classifies and completes every durable nonordered wire variant", async () => {
    const { db, runtimeId, ctx } = await setup();
    const fixture = JSON.parse(
      await readFile(
        new URL("../../../runtime/tests/fixtures/protocol_signals.json", import.meta.url),
        "utf8",
      ),
    ) as SignalEnvelope[];
    const signals = fixture
      .map((entry) => signalEnvelopeSchema.parse(entry).signal)
      .filter(
        (signal): signal is RuntimeSignal =>
          RUNTIME_SIGNAL_PROJECTION_STREAM[signal.type] === "signal_id_only" &&
          signal.type !== "PtyOutput" &&
          !isEphemeralRuntimeTelemetrySignal(signal),
      );
    expect(new Set(signals.map(({ type }) => type))).toEqual(
      new Set(
        runtimeSignalSchema.options
          .map((variant) => variant.shape.type.value)
          .filter(
            (type) =>
              RUNTIME_SIGNAL_PROJECTION_STREAM[type] === "signal_id_only" &&
              type !== "PtyOutput" &&
              !isEphemeralRuntimeTelemetrySignal({ type }),
          ),
      ),
    );

    for (const signal of signals) {
      const signalId = crypto.randomUUID();
      const signalCtx = { ...ctx, signalId };
      await handleRuntimeSignal(signal, signalCtx);
      await handleRuntimeSignal(signal, signalCtx);
      const [receipt] = await db
        .select({ result: runtimeSignalReceipts.result })
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
          ),
        );
      expect(receipt?.result, signal.type).toBe("completed");
    }
  });
  it("replays an ordered WorktreeChanged in its stored shape and classifies a legacy-shaped replay as permanent", async () => {
    const { db, scaffold, runtimeId, streamEpoch, signalId, spawnIncarnationId, ctx } =
      await setup();
    const legacy = {
      uncommittedOnly: true as const,
      type: "WorktreeChanged" as const,
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId,
      dirty: true,
      changedFiles: [],
    };
    const ordered = {
      ...legacy,
      streamEpoch,
      stateSequence: 1,
      observedAt: "2026-10-23T10:00:00.000Z",
    };

    const worktreeEvents = () =>
      db
        .select()
        .from(events)
        .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "WorktreeChanged")));
    await handleRuntimeSignal(ordered, ctx);
    const afterFirst = await worktreeEvents();
    await handleRuntimeSignal(ordered, ctx);
    const replayError = await handleRuntimeSignal(legacy, ctx).then(
      () => null,
      (error: Error) => error,
    );

    expect(replayError).toBeInstanceOf(RuntimeSignalReceiptIdentityConflictError);
    expect(replayError && permanentRuntimeSignalRejection(replayError, signalId)).toMatchObject({
      code: "receipt_identity_conflict",
    });
    const [receipt] = await db
      .select()
      .from(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );
    expect(afterFirst.length).toBeGreaterThan(0);
    expect(await worktreeEvents()).toEqual(afterFirst);
    expect(receipt).toMatchObject({ result: "completed", streamEpoch, stateSequence: 1 });
  });

  it("applies unreceived repository facts below a reconnect snapshot's high-water without moving the cursor", async () => {
    const { db, scaffold, runtimeId, streamEpoch, spawnIncarnationId, ctx } = await setup();
    // A reconnect's ActiveAgents installed the outbox append high-water, which
    // covers repository observations emitted while the socket was down.
    await setRuntimeStateStream(db, runtimeId, { epoch: streamEpoch, sequence: 10 });
    const agentId = String(scaffold.coordinator.id);
    const identity = { agentId, executionGeneration: 0, spawnIncarnationId, streamEpoch };

    await handleRuntimeSignal(
      {
        uncommittedOnly: true as const,
        ...identity,
        type: "WorktreeChanged",
        stateSequence: 3,
        observedAt: "2026-10-23T10:00:00.000Z",
        dirty: true,
        changedFiles: [],
      },
      { ...ctx, signalId: crypto.randomUUID() },
    );
    await handleRuntimeSignal(
      {
        ...identity,
        type: "CommitDetected",
        stateSequence: 4,
        observedAt: "2026-10-23T10:00:01.000Z",
        sha: "b".repeat(40),
        branch: "offline",
        message: "offline commit",
        changedFiles: [],
      },
      { ...ctx, signalId: crypto.randomUUID() },
    );

    const repositoryEvents = await db
      .select({
        eventType: events.eventType,
        lifecycleSubjectKind: events.lifecycleSubjectKind,
        payload: events.payload,
      })
      .from(events)
      .where(eq(events.taskId, scaffold.taskId));
    const worktree = repositoryEvents.filter(({ eventType }) => eventType === "WorktreeChanged");
    expect(
      worktree.filter(({ lifecycleSubjectKind }) => lifecycleSubjectKind === null),
    ).toHaveLength(1);
    for (const { payload } of worktree) {
      expect(payload).not.toHaveProperty("streamObsoleteReason");
    }
    const commits = await db
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(and(eq(artifacts.taskId, scaffold.taskId), eq(artifacts.type, "commit")));
    expect(commits).toHaveLength(1);
    const [cursor] = await db
      .select({ sequence: runtimeStateStreamCursors.sequence })
      .from(runtimeStateStreamCursors)
      .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId));
    expect(cursor?.sequence).toBe(10);
  });

  it("classifies only a lifecycle duplicate on the signal's own key as permanent", () => {
    const signalId = crypto.randomUUID();
    const own = new LifecycleDuplicateError("task", `runtime-signal:${signalId}:agent`);
    const other = new LifecycleDuplicateError(
      "task",
      `runtime-signal:${crypto.randomUUID()}:agent`,
    );

    expect(permanentRuntimeSignalRejection(own, signalId)).toEqual({
      code: "lifecycle_duplicate",
      detail: own.message,
    });
    expect(permanentRuntimeSignalRejection(other, signalId)).toBeNull();
    expect(permanentRuntimeSignalRejection(new Error("transient"), signalId)).toBeNull();
  });

  it.each(["closed", "moved", "current"] as const)(
    "records exact ordered task-local failure evidence for a %s task",
    async (mode) => {
      const { db, scaffold, runtimeId, streamEpoch, signalId, spawnIncarnationId, turnEpoch, ctx } =
        await setup();
      const authority = ctx.sessionAuthority;
      if (!authority) throw new Error("authority missing");
      const [state] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, scaffold.taskId));
      if (!state) throw new Error("task state missing");
      await db
        .update(agents)
        .set({ lastLifecycleEventId: null })
        .where(eq(agents.id, scaffold.coordinator.id));
      const signal = {
        type: "AgentStateChanged" as const,
        agentId: String(scaffold.coordinator.id),
        streamEpoch,
        stateSequence: 1,
        executionGeneration: 0,
        spawnIncarnationId,
        turnEpoch,
        state: { newState: "working" as const },
      };
      const failure = await handleRuntimeSignal(signal, ctx).catch((error: Error) => error);
      expect(failure).toBeInstanceOf(TaskLocalRuntimeProcessingError);
      if (!(failure instanceof Error)) throw new Error("expected receipt to fail");
      expect(permanentRuntimeSignalRejection(failure, signalId, signal)?.code).toBe(
        "task_local_processing_failed",
      );
      expect(
        permanentRuntimeSignalRejection(failure, signalId, { ...signal, agentId: "999" }),
      ).toBeNull();
      expect(
        permanentRuntimeSignalRejection(failure, signalId, { ...signal, executionGeneration: 1 }),
      ).toBeNull();
      expect(
        permanentRuntimeSignalRejection(failure, signalId, {
          type: "AuthComplete",
          adapterType: "claude",
        }),
      ).toBeNull();
      const unbound = new TaskLocalRuntimeProcessingError(
        {
          taskId: scaffold.taskId,
          agentId: scaffold.coordinator.id,
          taskCycle: state.cycle,
          stage: "unbound",
        },
        new Error("not in receipt"),
      );
      expect(permanentRuntimeSignalRejection(unbound, signalId, signal)).toBeNull();
      if (mode === "moved") {
        await db
          .update(taskStates)
          .set({ cycle: state.cycle + 1 })
          .where(eq(taskStates.taskId, scaffold.taskId));
      }
      if (mode === "closed") {
        await db
          .update(taskStates)
          .set({
            phase: "closed",
            outcome: "error",
            closureCause: "runtime",
            finishedAt: new Date(),
          })
          .where(eq(taskStates.taskId, scaffold.taskId));
      }
      const result = await runtimeWebSocketDeps.rejectSignal?.({
        runtimeId,
        signalId,
        signal,
        authority,
        error: failure,
        envelope: JSON.stringify(signal),
        outboxOrdinal: 7,
      });
      expect(result?.code).toBe("task_local_processing_failed");
      const [ledger] = await db
        .select()
        .from(runtimeSignalRejections)
        .where(eq(runtimeSignalRejections.signalId, signalId));
      expect(ledger).toMatchObject({
        runtimeId,
        signalId,
        agentId: signal.agentId,
        code: "task_local_processing_failed",
        stateSequence: 1,
        outboxOrdinal: 7,
      });
      expect(JSON.parse(ledger?.detail ?? "{}")).toMatchObject({
        taskId: scaffold.taskId,
        agentId: scaffold.coordinator.id,
        taskCycle: state.cycle,
        executionGeneration: 0,
        spawnIncarnationId,
      });
      const effects = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, scaffold.taskId),
            eq(taskEffects.effectKind, "runtime_processing_failure"),
          ),
        );
      expect(effects).toHaveLength(mode === "current" ? 1 : 0);
      if (mode === "current") {
        expect(effects[0]?.payload).toMatchObject({
          reportedProcesses: [
            {
              agentId: scaffold.coordinator.id,
              runtimeId,
              executionGeneration: 0,
              spawnIncarnationId,
            },
          ],
        });
      }
    },
  );

  it("raises a lifecycle duplicate when an ordered spawn replays after its receipt is gone", async () => {
    const { db, scaffold, runtimeId, streamEpoch, signalId, spawnIncarnationId, ctx } =
      await setup();
    const signal = {
      type: "AgentSpawned" as const,
      streamEpoch,
      stateSequence: 1,
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 0,
      spawnIncarnationId,
      pid: 4321,
      worktreePath: "/tmp/swept-receipt",
    };
    await handleRuntimeSignal(signal, ctx);
    await db
      .delete(runtimeSignalReceipts)
      .where(
        and(
          eq(runtimeSignalReceipts.runtimeId, runtimeId),
          eq(runtimeSignalReceipts.signalId, signalId),
        ),
      );

    const replayError = await handleRuntimeSignal(signal, ctx).then(
      () => null,
      (error: Error) => error,
    );

    expect(replayError).toBeInstanceOf(Error);
    expect(replayError && permanentRuntimeSignalRejection(replayError, signalId)).toMatchObject({
      code: "lifecycle_duplicate",
    });
  });
});

describe("receipted toolchain installation reports", () => {
  it.each(["failed", "timedOut", "ok"] as const)(
    "projects %s and only notifies exact waited agents' tasks, including an already-settled spawn",
    async (outcome) => {
      const { db, pglite, scaffold, runtimeId, streamEpoch, spawnIncarnationId, ctx } =
        await setup();
      const instanceId = crypto.randomUUID();
      const installRunId = ulid();
      await db
        .update(runtimes)
        .set({ activeInstanceId: instanceId })
        .where(eq(runtimes.id, runtimeId));
      const { runtimeId: otherRuntime } = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      const { runtimeId: foreignRuntime } = await createTestRuntime(db, {
        accountId: crypto.randomUUID(),
      });
      async function candidate(runtime: string, sameAccount = true) {
        const task = await scaffoldTask(db, {
          ...(sameAccount ? { accountId: scaffold.accountId, userId: scaffold.userId } : {}),
          withWorker: false,
          withRuntime: { coordinatorRuntimeId: runtime },
        });
        const spawnIncarnationId = crypto.randomUUID();
        await db
          .update(agents)
          .set({ turnIncarnationId: spawnIncarnationId })
          .where(eq(agents.id, task.coordinator.id));
        return {
          taskId: task.taskId,
          identity: {
            agentId: String(task.coordinator.id),
            executionGeneration: 0,
            spawnIncarnationId,
          },
        };
      }
      const matched = await candidate(runtimeId);
      const anotherMatched = await candidate(runtimeId);
      const staleGeneration = await candidate(runtimeId);
      const staleIncarnation = await candidate(runtimeId);
      const otherSocket = await candidate(otherRuntime);
      const foreignAccount = await candidate(foreignRuntime, false);
      await candidate(runtimeId); // Valid agent, but not in the wait set.
      const exact = {
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId,
      };
      const siblingIncarnation = crypto.randomUUID();
      const [sibling] = await db
        .insert(agents)
        .values({
          taskId: scaffold.taskId,
          roleId: scaffold.coordinatorRoleId,
          runtimeId,
          state: "unknown",
          wireName: "waiting-sibling",
          worktreePath: "",
          branchName: "",
          instanceIndex: 2,
          turnIncarnationId: siblingIncarnation,
          agentConfig: { type: "claude", model: "sonnet" },
        })
        .returning({ id: agents.id });
      if (!sibling) throw new Error("waiting sibling missing");
      const wakeId = crypto.randomUUID();
      await db.insert(taskEffects).values({
        id: wakeId,
        taskId: scaffold.taskId,
        originCycle: 1,
        originKey: "test:toolchain-install:wake",
        effectKind: "runtime_wake",
        target: exact.agentId,
        runtimeId,
        ...exact,
        availableAt: new Date(Date.now() + 60 * 60_000),
        payload: { reason: "awaiting spawn evidence" },
      });
      await handleRuntimeSignal(
        { type: "AgentSpawned", streamEpoch, stateSequence: 1, pid: 1234, ...exact },
        { ...ctx, signalId: crypto.randomUUID() },
      );
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, wakeId)))[0]?.state,
      ).toBe("succeeded");
      expect(
        (await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id)))[0]?.pid,
      ).toBe(1234);

      const { queries } = observeTestDatabase(pglite);
      const publication = vi.spyOn(userSignals, "publishForRuntime");
      const registration = vi.spyOn(dispatchCollection, "collectPostcommitPublication");
      const eventInserts = () => queries.filter(({ sql }) => /^insert into "events"/i.test(sql));
      try {
        const snapshot = async () =>
          (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0];
        const reports = async () =>
          await db
            .select({
              id: events.id,
              dedupeKey: events.dedupeKey,
              source: events.source,
              taskId: events.taskId,
              agentId: events.agentId,
              payload: events.payload,
            })
            .from(events)
            .where(eq(events.eventType, "SystemExternalFailed"))
            .orderBy(events.taskId);
        const started = { type: "ToolchainsInstallStarted" as const, installRunId, instanceId };
        if (outcome !== "ok") {
          await handleRuntimeSignal(started, { ...ctx, signalId: crypto.randomUUID() });
          expect((await snapshot())?.toolchainsStatus).toBe("preparing");
        }
        const error = "mise could not finish";
        const errorTail = "Fetching tool\nConnection stalled";
        const finished = {
          type: "ToolchainsInstallFinished" as const,
          installRunId,
          instanceId,
          outcome,
          ...(outcome === "ok" ? {} : { error, errorTail }),
          waitedAgents: [
            exact,
            matched.identity,
            anotherMatched.identity,
            { ...exact, agentId: String(sibling.id), spawnIncarnationId: siblingIncarnation },
            { ...staleGeneration.identity, executionGeneration: 1 },
            { ...staleIncarnation.identity, spawnIncarnationId: crypto.randomUUID() },
            otherSocket.identity,
            foreignAccount.identity,
            { ...exact, agentId: "2147483647" },
          ],
        };
        await handleRuntimeSignal(finished, ctx);
        const terminal = await snapshot();
        expect(terminal).toMatchObject(
          outcome === "ok"
            ? { toolchainsStatus: "ready" }
            : {
                toolchainsStatus: "failed",
                toolchainsError: error,
                toolchainsErrorTail: errorTail,
              },
        );
        const receipt = await db
          .select()
          .from(runtimeSignalReceipts)
          .where(
            and(
              eq(runtimeSignalReceipts.runtimeId, runtimeId),
              eq(runtimeSignalReceipts.signalId, ctx.signalId),
            ),
          );
        expect(receipt).toHaveLength(1);
        expect(receipt[0]).toMatchObject({
          result: "completed",
          signalType: "ToolchainsInstallFinished",
        });
        const notices = await reports();
        expect(notices.map(({ taskId }) => taskId)).toEqual(
          outcome === "ok" ? [] : [scaffold.taskId, matched.taskId, anotherMatched.taskId].sort(),
        );
        expect(eventInserts()).toHaveLength(outcome === "ok" ? 0 : 1);
        const noticeKeys = notices.map(({ id }) => `task-event:${id}`);
        const registeredNoticeKeys = () =>
          registration.mock.calls
            .flatMap(([, key], index) =>
              noticeKeys.includes(key) && registration.mock.results[index]?.value === true
                ? [key]
                : [],
            )
            .sort();
        expect(registeredNoticeKeys()).toEqual(noticeKeys.toSorted());
        for (const notice of notices) {
          expect(notice).toMatchObject({
            agentId: null,
            source: "system",
            dedupeKey: `toolchain-install:${runtimeId}:${installRunId}`,
            payload: {
              type: "SystemExternalFailed",
              operation: "toolchain_install",
              reason: `Runtime test-runtime could not install its toolchains (${outcome === "timedOut" ? "timed out after 10 min" : "install failed"}). Agents started without them.`,
              errorTail,
            },
          });
        }
        const transitionCount = outcome === "ok" ? 1 : 2;
        expect(publication).toHaveBeenCalledTimes(transitionCount);
        await handleRuntimeSignal(started, { ...ctx, signalId: crypto.randomUUID() });
        await handleRuntimeSignal(finished, ctx);
        await handleRuntimeSignal(finished, { ...ctx, signalId: crypto.randomUUID() });
        await handleRuntimeSignal(
          { ...finished, outcome: "failed", error: "stale", instanceId: crypto.randomUUID() },
          { ...ctx, signalId: crypto.randomUUID() },
        );
        await handleRuntimeSignal(
          { ...finished, outcome: "failed", error: "wrong run", installRunId: ulid() },
          { ...ctx, signalId: crypto.randomUUID() },
        );
        expect(await snapshot()).toEqual(terminal);
        expect(await reports()).toEqual(notices);
        expect(eventInserts()).toHaveLength(outcome === "ok" ? 0 : 1);
        expect(registeredNoticeKeys()).toEqual(noticeKeys.toSorted());
        expect(publication).toHaveBeenCalledTimes(transitionCount);
      } finally {
        registration.mockRestore();
        publication.mockRestore();
      }
    },
  );
});
