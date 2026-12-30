import {
  observeShortLockTimeout,
  installAgentErrorAudit,
  contentionAccounting,
  contentionRetryTime,
} from "../helpers/postgres-task-state";
import { runtimeStateStreamCursors } from "@/server/db/schema";
import { resolveCoordinatorStartConfig } from "@/server/engine/coordinator-start-config";
import {
  readScheduledDispatchConfigurations,
  spawnCoordinatorAndDeliverTask,
} from "@/server/engine/scheduled-dispatch";
/**
 * Runtime commands whose process the runtime lost.
 *
 * Real sockets through `startRuntimeWsTestServer` against real PostgreSQL. A
 * "process" here is a peer with its own Handshake `instanceId`; a reconnect of
 * the same process reuses it.
 */
import { setTestDb } from "@/server/db/client";
import type { JsonValue } from "@/lib/json-value";
import {
  accountIntegrations,
  agents,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  tasks,
  taskStates,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  settleLostRuntimeCommands,
  stampRuntimeCommandProcessAbsence,
} from "@/server/engine/lost-runtime-commands";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import * as runtimeSignals from "@/server/runtime/signals";
import { sweepOwnerlessPendingInputs } from "@/server/engine/pending-input-outbox";
import {
  authorityForRuntime,
  localReadySessions,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import {
  controlPlaneToRuntimeMessageSchema,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeCommandBody,
} from "@/server/runtime/protocol";
import { deferredPostCommitWork } from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  runtimeSpawnAttemptFromEffect,
  runtimeWakeAttemptFromEffect,
} from "@/server/task-state/effects/runtime-spawn";
import { FIRST_START_TRANSIENT_RETRY_LIMIT } from "@/server/task-state/effects/first-start-retry-policy";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { RawData } from "ws";
import { setGitPatAccess } from "@/server/git/pat-lifecycle";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { must, waitFor } from "../helpers/assert";
import { heldDelivery } from "../helpers/postgres-lock-probes";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { activeAgentsSignal, signalEnvelope } from "../helpers/runtime-signal";
import WebSocket from "../helpers/runtime-test-websocket";
import { startRuntimeWsTestServer } from "../helpers/runtime-ws-server";
import { FIXTURE_GIT_ROUTE, scaffoldVerifiedGitTask } from "../helpers/verified-git-execution";

const ADAPTERS = [
  {
    id: "claude" as const,
    name: "Claude",
    models: [
      { efforts: [], id: "opus" },
      { efforts: [], id: "sonnet" },
    ],
  },
];

type Db = Awaited<ReturnType<PostgresTestEnv["session"]>>["db"];

const FIXTURE_REPO_PROBE_RESULT = {
  ok: true,
  value: {
    gitProvider: FIXTURE_GIT_ROUTE.verifiedOwner.provider,
    defaultBranch: "main",
    repoId: FIXTURE_GIT_ROUTE.verifiedOwner.repositoryId,
  },
};

interface Peer {
  ws: WebSocket;
  instanceId: string;
  connectionId: string;
  streamEpoch: string;
  commands: { commandId: string; command: RuntimeCommandBody }[];
  autoAck: boolean;
  ackedCommands: string[];
  ack: (commandId: string, result?: JsonValue) => void;
  signal: (signal: object) => void;
  /** Send an ordered state signal on this process's own stream. */
  ordered: (signal: object) => void;
  snapshot: (agents: Parameters<typeof activeAgentsSignal>[0]) => void;
}

const peers: Peer[] = [];

function rawText(raw: RawData): string {
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.from(raw).toString("utf8");
}

async function connectPeer(
  port: number,
  runtime: { runtimeId: string; apiKey: string },
  opts: {
    instanceId: string;
    autoAck: boolean;
    protocolVersion?: number;
  },
): Promise<Peer> {
  const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws/runtime`);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
  });
  ws.on("error", () => undefined);
  const send = (frame: object) => {
    ws.send(JSON.stringify(frame));
  };
  let stateSequence = 0;
  const peer: Peer = {
    ws,
    instanceId: opts.instanceId,
    connectionId: crypto.randomUUID(),
    streamEpoch: crypto.randomUUID(),
    commands: [],
    autoAck: opts.autoAck,
    ackedCommands: [],
    ack: (commandId, result) => {
      send({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId,
        accepted: true,
        ...(result === undefined ? {} : { result }),
      });
      peer.ackedCommands.push(commandId);
    },
    signal: (signal) => {
      send(signalEnvelope(signal));
    },
    ordered: (signal) => {
      stateSequence += 1;
      send(signalEnvelope({ ...signal, streamEpoch: peer.streamEpoch, stateSequence }));
    },
    snapshot: (snapshotAgents) => {
      send(
        signalEnvelope(
          activeAgentsSignal(snapshotAgents, peer.connectionId, {
            streamEpoch: peer.streamEpoch,
            stateSequenceHighWater: 0,
          }),
        ),
      );
    },
  };
  ws.on("message", (raw: RawData) => {
    const parsed = controlPlaneToRuntimeMessageSchema.safeParse(JSON.parse(rawText(raw)));
    if (!parsed.success) return;
    const { commandId, command } = parsed.data;
    peer.commands.push({ commandId, command });
    // The test peer stands in for a provider at this exact route. Lifecycle ACKs
    // can still be controlled independently to model an unacked spawn or wake.
    if (
      command.type === "ProviderOp" &&
      command.op.type === "probe" &&
      command.provider === FIXTURE_GIT_ROUTE.verifiedOwner.provider &&
      command.repoUrl === FIXTURE_GIT_ROUTE.repoUrl
    ) {
      peer.ack(commandId, FIXTURE_REPO_PROBE_RESULT);
    } else if (peer.autoAck) peer.ack(commandId);
  });
  peers.push(peer);
  const handshake = signalEnvelope({
    type: "Handshake",
    store: { encrypted: false, tokenKid: null },
    instanceId: opts.instanceId,
    runtimeId: runtime.runtimeId,
    connectionId: peer.connectionId,
    apiKey: runtime.apiKey,
    version: "test",
    capabilities: [],
    availableAdapters: ADAPTERS,
  });
  send(opts.protocolVersion === undefined ? handshake : { ...handshake, v: opts.protocolVersion });
  return peer;
}

async function closePeer(peer: Peer, db: Db, runtimeId: string): Promise<void> {
  const closed = new Promise<void>((resolve) => {
    peer.ws.once("close", () => {
      resolve();
    });
  });
  peer.ws.terminate();
  await closed;
  await waitFor(
    async () => (await runtimeRow(db, runtimeId)).activeConnectionId !== peer.connectionId,
    { message: "closed peer kept runtime authority" },
  );
}

async function runtimeRow(db: Db, runtimeId: string) {
  const [row] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)).limit(1);
  if (!row) throw new Error("missing runtime");
  return row;
}

async function agentRow(db: Db, agentId: number) {
  const [row] = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!row) throw new Error("missing agent");
  return row;
}

async function effectRow(db: Db, effectId: string) {
  const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, effectId)).limit(1);
  if (!row) throw new Error("missing effect");
  return row;
}

async function waitForAuthority(db: Db, runtimeId: string, peer: Peer): Promise<void> {
  await waitFor(
    async () => (await runtimeRow(db, runtimeId)).activeConnectionId === peer.connectionId,
    { message: `peer ${peer.instanceId} never took runtime authority` },
  );
}

async function waitForSnapshot(db: Db, runtimeId: string, peer: Peer): Promise<void> {
  await waitFor(
    async () =>
      (
        await db
          .select()
          .from(runtimeStateStreamCursors)
          .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId))
      )[0]?.epoch === peer.streamEpoch,
    { message: `snapshot from ${peer.instanceId} never installed` },
  );
}

/** Connect a process and report the given agents, as a runtime does after its Handshake. */
async function startProcess(
  port: number,
  db: Db,
  runtime: { runtimeId: string; apiKey: string },
  opts: {
    instanceId: string;
    autoAck: boolean;
    report?: Parameters<typeof activeAgentsSignal>[0];
  },
): Promise<Peer> {
  const peer = await connectPeer(port, runtime, opts);
  await waitForAuthority(db, runtime.runtimeId, peer);
  peer.snapshot(opts.report ?? []);
  await peer.ws.waitForReady();
  await waitForSnapshot(db, runtime.runtimeId, peer);
  return peer;
}

/** A dormant coordinator with a queued input. */
async function seedDormantCoordinator(db: Db) {
  const scaffold = await scaffoldVerifiedGitTask(db, {
    taskStatus: "running",
    withWorker: false,
    coordinatorState: "unknown",
  });
  const runtime = await createTestRuntime(db, {
    accountId: scaffold.accountId,
    availableAdapters: ADAPTERS,
  });
  await db
    .update(agents)
    .set({
      runtimeId: runtime.runtimeId,
      state: "unknown",
      pid: null,
      executionGeneration: 1,
      turnIncarnationId: crypto.randomUUID(),
    })
    .where(eq(agents.id, scaffold.coordinator.id));
  await db.insert(pendingAgentInputs).values({
    id: ulid(),
    taskId: scaffold.taskId,
    targetAgentId: scaffold.coordinator.id,
    kind: "review_notice",
    payload: "provider result feedback",
    notificationId: `provider-result-feedback:${ulid()}`,
  });
  return { ...scaffold, ...runtime };
}

/** Retain exact admission/owner witnesses if a dispatch barrier fails. */
async function withStartEvidence<T>(
  db: Db,
  runtimeId: string,
  taskId: string,
  observe: () => Promise<T>,
): Promise<T> {
  try {
    return await observe();
  } catch (error) {
    console.error("lost-start barrier evidence", {
      runtime: await runtimeRow(db, runtimeId).then((r) => ({
        id: r.id,
        instanceId: r.activeInstanceId,
        activeConnectionId: r.activeConnectionId,
        activeConnectionSeq: r.activeConnectionSeq,
        connectionLeaseAt: r.connectionLeaseAt,
      })),
      authority: authorityForRuntime(runtimeId),
      localReady: localReadySessions().filter((r) => r.runtimeId === runtimeId),
      cursor: await db
        .select()
        .from(runtimeStateStreamCursors)
        .where(eq(runtimeStateStreamCursors.runtimeId, runtimeId)),
      pending: await db
        .select({
          id: pendingAgentInputs.id,
          targetAgentId: pendingAgentInputs.targetAgentId,
          deliveryAttemptId: pendingAgentInputs.deliveryAttemptId,
          dispatchClaimedAt: pendingAgentInputs.dispatchClaimedAt,
          sentSpawnIncarnationId: pendingAgentInputs.sentSpawnIncarnationId,
        })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, taskId)),
      effects: await db
        .select({
          id: taskEffects.id,
          agentId: taskEffects.agentId,
          effectKind: taskEffects.effectKind,
          state: taskEffects.state,
          attemptState: taskEffects.attemptState,
          executionGeneration: taskEffects.executionGeneration,
          spawnIncarnationId: taskEffects.spawnIncarnationId,
          dispatchConnectionSeq: taskEffects.dispatchConnectionSeq,
          dispatchInstanceId: taskEffects.dispatchInstanceId,
          leaseToken: taskEffects.leaseToken,
          leaseExpiresAt: taskEffects.leaseExpiresAt,
        })
        .from(taskEffects)
        .where(eq(taskEffects.taskId, taskId)),
      peers: peers.map((peer) => ({
        instanceId: peer.instanceId,
        connectionId: peer.connectionId,
        streamEpoch: peer.streamEpoch,
        ackedCommands: peer.ackedCommands,
        commands: peer.commands.flatMap(({ commandId, command }) =>
          command.type === "SpawnAgent"
            ? [
                {
                  commandId,
                  agentId: command.agentId,
                  executionGeneration: command.executionGeneration,
                  spawnIncarnationId: command.spawnIncarnationId,
                },
              ]
            : [],
        ),
      })),
    });
    throw error;
  }
}

/** Join the exact socket command and its recorded ACK, not just sweep ownership. */
async function wakeForQueuedInput(
  db: Db,
  runtimeId: string,
  taskId: string,
  agentId: number,
  peer: Peer,
) {
  await sweepOwnerlessPendingInputs(db, { runtimeId });
  await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
  await runEffectSweep(db, { kinds: ["runtime_spawn", "runtime_wake"] });
  return withStartEvidence(db, runtimeId, taskId, async () => {
    const sent = await waitFor(
      () =>
        peer.commands.find(
          ({ command }) => command.type === "SpawnAgent" && command.agentId === String(agentId),
        ),
      { message: "the queued input sent no exact SpawnAgent" },
    );
    if (sent.command.type !== "SpawnAgent") throw new Error("not a spawn command");
    const command = sent.command;
    expect(command.gitConfig).toMatchObject(FIXTURE_GIT_ROUTE);
    const start = await waitFor(
      async () => {
        const [row] = await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, taskId),
              eq(taskEffects.runtimeId, runtimeId),
              eq(taskEffects.agentId, String(agentId)),
              eq(taskEffects.executionGeneration, command.executionGeneration),
              eq(taskEffects.spawnIncarnationId, command.spawnIncarnationId),
              eq(taskEffects.attemptState, "dispatched"),
              eq(taskEffects.state, "ambiguous"),
            ),
          );
        if (!row || (row.effectKind !== "runtime_spawn" && row.effectKind !== "runtime_wake"))
          return undefined;
        const owner =
          row.effectKind === "runtime_spawn"
            ? runtimeSpawnAttemptFromEffect(row)
            : runtimeWakeAttemptFromEffect(row);
        return owner.commandId === sent.commandId &&
          row.ambiguityDetail &&
          typeof row.ambiguityDetail === "object" &&
          "kind" in row.ambiguityDetail &&
          row.ambiguityDetail.kind === "spawn_ack_without_evidence"
          ? row
          : undefined;
      },
      { message: "the exact SpawnAgent ACK never settled ambiguous" },
    );
    expect(peer.ackedCommands).toContain(sent.commandId);
    return start;
  });
}

/** A created task whose coordinator has never started. */
async function seedFirstStart(db: Db) {
  const scaffold = await scaffoldVerifiedGitTask(db, {
    taskStatus: "created",
    withWorker: false,
    coordinatorState: "unknown",
  });
  const runtime = await createTestRuntime(db, {
    accountId: scaffold.accountId,
    availableAdapters: ADAPTERS,
  });
  return { ...scaffold, ...runtime };
}

/** Commit one start of this kind for a connected process, without sending it. */
async function seedUnsentStart(
  db: Db,
  port: number,
  kind: "first start" | "restart" | "wake",
  idle: () => Promise<void>,
) {
  const s = kind === "first start" ? await seedFirstStart(db) : await seedDormantCoordinator(db);
  const peer = await startProcess(port, db, s, { instanceId: crypto.randomUUID(), autoAck: true });
  await db
    .update(runtimes)
    .set({ lastUsageProbeAt: new Date() })
    .where(eq(runtimes.id, s.runtimeId));
  if (kind === "first start")
    await deferredPostCommitWork.run([], () =>
      startFixtureTask(db, { taskId: s.taskId, runtimeId: s.runtimeId }),
    );
  else await insertLaterStart(db, s, kind);
  const starts = await db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, s.taskId),
        eq(taskEffects.effectKind, kind === "wake" ? "runtime_wake" : "runtime_spawn"),
      ),
    );
  expect(starts).toMatchObject([{ state: "pending" }]);
  await idle();
  return { s, peer, start: must(starts[0], kind) };
}

/** Production sends a later start as soon as it is armed, so arm this one by hand. */
async function insertLaterStart(
  db: Db,
  s: Awaited<ReturnType<typeof seedDormantCoordinator>>,
  kind: "restart" | "wake",
) {
  const agent = await agentRow(db, s.coordinator.id);
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
  const owner = {
    runtimeId: s.runtimeId,
    executionGeneration: agent.executionGeneration,
    spawnIncarnationId: crypto.randomUUID(),
  };
  const id = ulid();
  await db.transaction(async (tx) => {
    await appendAndProjectAgentLifecycle(tx, {
      previousLifecycleEventId: agent.lastLifecycleEventId,
      taskId: s.taskId,
      agentId: agent.id,
      dedupeKey: ulid(),
      source: "system",
      payload: { type: "AgentLifecycleSpawnRequested", agentId: agent.id, ...owner },
    });
    await tx.insert(taskEffects).values({
      id,
      taskId: s.taskId,
      effectKind: kind === "wake" ? "runtime_wake" : "runtime_spawn",
      target: String(agent.id),
      agentId: String(agent.id),
      ...owner,
      originCycle: must(state, "task state").cycle,
      payload: kind === "wake" ? { reason: "test" } : { requestId: id },
    });
  });
}

const spawnsSent = (peer: Peer) =>
  peer.commands.filter(({ command }) => command.type === "SpawnAgent");

/** Commit canonical first start and dispatch it to the connected process. */
async function dispatchFirstStart(db: Db, s: Awaited<ReturnType<typeof seedFirstStart>>) {
  await db
    .update(runtimes)
    .set({ lastUsageProbeAt: new Date() })
    .where(eq(runtimes.id, s.runtimeId));
  await deferredPostCommitWork.run([], () =>
    startFixtureTask(db, { taskId: s.taskId, runtimeId: s.runtimeId }),
  );
  const [spawn] = await db
    .select()
    .from(taskEffects)
    .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.effectKind, "runtime_spawn")));
  if (!spawn) throw new Error("missing first start");
  if (spawn.attemptState !== "dispatched") {
    await runEffectSweep(db, { effectIds: [spawn.id] });
  }
  return spawn;
}

describePostgres("lost runtime commands", () => {
  let env: PostgresTestEnv;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "lost_runtime_start", schema: { kind: "app" } });
  }, 180_000);

  beforeEach(() => {
    resetRuntimeConnectionsForTests();
    process.env.MCP_SESSION_JWT_SECRET = "test-mcp-jwt-secret-min-16-chars!!";
    process.env.UNC_PUBLIC_URL = "http://127.0.0.1:3000";
  });

  afterAll(async () => {
    resetRuntimeConnectionsForTests();
    setTestDb(null);
    await env.destroy();
  });

  async function withHarness(
    label: string,
    body: (db: Db, port: number, idle: () => Promise<void>) => Promise<void>,
  ): Promise<void> {
    const session = await env.session(label);
    setTestDb(session.db);
    const { port, idle, close } = await startRuntimeWsTestServer();
    try {
      await body(session.db, port, idle);
    } finally {
      await idle();
      await flushBackgroundWork();
      await idle();
      for (const peer of peers.splice(0)) peer.ws.terminate();
      await close();
      await idle();
      await flushBackgroundWork();
      setTestDb(null);
      vi.restoreAllMocks();
      // Each idle backend keeps tens of MiB, so a case must not leave its own to the next one.
      await session.end();
    }
  }

  it.each([
    ["first start", "runtimes", "before markDispatched"],
    ["first start", "runtimes", "after markDispatched"],
    ["first start", "accounts", "before markDispatched"],
    ["first start", "accounts", "after markDispatched"],
    ["restart", "accounts", "before markDispatched"],
    ["restart", "accounts", "after markDispatched"],
    ["wake", "accounts", "before markDispatched"],
    ["wake", "accounts", "after markDispatched"],
  ] as const)(
    "retries %s contention on %s %s without a terminal failure",
    async (kind, table, phase) => {
      await withHarness(`${kind} contention ${table} ${phase}`, async (db, port, idle) => {
        const { s, peer, start: spawn } = await seedUnsentStart(db, port, kind, idle);
        const worker = await env.session("contended start worker");
        const holder = await env.session("contended start holder");
        const auditSession = await env.session("contended start audit");
        const audit = await installAgentErrorAudit(auditSession, s.taskId, s.coordinator.id);
        // Without a session limit, only the spawn's own cap can end its account wait.
        const observed = await observeShortLockTimeout(
          worker.db.$client,
          table === "accounts" ? "0" : undefined,
        );
        const baseline = await contentionAccounting(auditSession, spawn.id, s.coordinator.id);
        let holding = false;
        const hold = async () => {
          await holder.query("BEGIN");
          await holder.query(`SELECT id FROM ${table} WHERE id=$1 FOR UPDATE`, [
            table === "runtimes" ? s.runtimeId : s.accountId,
          ]);
          holding = true;
        };
        // Hold right after the committed claim or mark, not inside its transaction or the send.
        const dispatchedDb = new Proxy(worker.db, {
          get(source, property, receiver) {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- transparent database proxy.
            if (property !== "transaction") return Reflect.get(source, property, receiver);
            return async <T>(body: Parameters<Db["transaction"]>[0]): Promise<T> => {
              const result = await source.transaction(body);
              if (
                !holding &&
                (await effectRow(db, spawn.id)).attemptState ===
                  (phase === "after markDispatched" ? "dispatched" : "claimed")
              ) {
                expect(spawnsSent(peer)).toEqual([]);
                await hold();
              }
              return result as T;
            };
          },
        });
        let sweep: ReturnType<typeof runEffectSweep> | undefined;
        try {
          sweep = runEffectSweep(dispatchedDb, { effectIds: [spawn.id] });
          const drained = Promise.allSettled([sweep]);
          await env.waitUntilBlocked(worker, { operation: sweep });
          expect(await sweep).toMatchObject({ claimed: 1, failed: 0, ambiguous: 0 });
          await drained;
          expect(observed.timeouts().some((query) => query.sql.includes(table))).toBe(true);
          const pending = await effectRow(db, spawn.id);
          expect(pending).toMatchObject({
            state: "pending",
            attemptState: "claimed",
            dispatchedAt: null,
          });
          expect(pending.availableAt.getTime()).toBeGreaterThan(spawn.availableAt.getTime());
          expect(await contentionAccounting(auditSession, spawn.id, s.coordinator.id)).toEqual(
            baseline,
          );
          expect(spawnsSent(peer)).toEqual([]);
          await audit.assertClean(env);
          await holder.query("ROLLBACK");
          const now = await contentionRetryTime(auditSession, spawn.id);
          await db
            .update(runtimes)
            .set({ connectionLeaseAt: now })
            .where(eq(runtimes.id, s.runtimeId));
          await runEffectSweep(worker.db, { effectIds: [spawn.id], now });
          const sent = await effectRow(db, spawn.id);
          expect(spawnsSent(peer)).toHaveLength(1);
          peer.ordered({
            type: "AgentSpawned",
            agentId: String(s.coordinator.id),
            executionGeneration: sent.executionGeneration,
            spawnIncarnationId: sent.spawnIncarnationId,
            pid: 4343,
            turnEpoch: 0,
          });
          await waitFor(async () => (await effectRow(db, spawn.id)).state === "succeeded", {
            message: "retried start did not settle from AgentSpawned",
          });
          await idle();
          await audit.assertClean(env);
        } finally {
          await holder.query("ROLLBACK");
          await Promise.allSettled([sweep]);
          await observed.restore();
          await audit.drop();
          await Promise.all([worker.end(), holder.end(), auditSession.end()]);
        }
      });
    },
  );

  it.each(["first start", "restart", "wake"] as const)(
    "sends a %s while overlapping deliveries hold its account",
    async (kind) => {
      await withHarness(`${kind} under deliveries`, async (db, port, idle) => {
        const { s, peer, start } = await seedUnsentStart(db, port, kind, idle);
        const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
        const repository = { ...s, remoteId: must(task?.remoteId, "task remote") };
        const worker = await env.session("start under deliveries");
        const sessions = [await env.session("one delivery"), await env.session("next delivery")];
        const deliveries = sessions.map((session) => heldDelivery(session, repository));
        try {
          await Promise.all(deliveries.map(({ ready }) => ready));
          expect(await runEffectSweep(worker.db, { effectIds: [start.id] })).toMatchObject({
            claimed: 1,
            failed: 0,
          });
          expect(spawnsSent(peer)).toHaveLength(1);
          expect(await effectRow(db, start.id)).toMatchObject({ attemptState: "dispatched" });
        } finally {
          await Promise.allSettled(deliveries.map(({ end }) => end()));
          await Promise.all([worker, ...sessions].map((session) => session.end()));
        }
      });
    },
  );

  it.each([
    ["restart", "narrows", { mode: "selected_projects", projectIds: [] }],
    ["restart", "widens", { mode: "all_projects" }],
    ["wake", "narrows", { mode: "selected_projects", projectIds: [] }],
    ["wake", "widens", { mode: "all_projects" }],
  ] as const)(
    "refuses the send of a %s when the access of its credential %s after its mark",
    async (kind, change, access) => {
      await withHarness(`${kind} access ${change}`, async (db, port, idle) => {
        const { s, peer, start } = await seedUnsentStart(db, port, kind, idle);
        const changeAccess = async () => {
          const [pat] = await db
            .select()
            .from(accountIntegrations)
            .where(eq(accountIntegrations.accountId, s.accountId));
          const saved = must(pat, "account credential");
          await setGitPatAccess(db, {
            accountId: s.accountId,
            actorUserId: s.userId,
            integrationId: saved.id,
            lifecycleRevision: saved.lifecycleRevision,
            accessRevision: saved.accessRevision,
            access,
          });
        };
        let changed = false;
        const changing = new Proxy(db, {
          get(source, property, receiver) {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- transparent database proxy.
            if (property !== "transaction") return Reflect.get(source, property, receiver);
            return async <T>(body: Parameters<Db["transaction"]>[0]): Promise<T> => {
              const result = await source.transaction(body);
              if (!changed && (await effectRow(db, start.id)).attemptState === "dispatched") {
                changed = true;
                await changeAccess();
              }
              return result as T;
            };
          },
        });
        await runEffectSweep(changing, { effectIds: [start.id] });
        expect(changed).toBe(true);
        expect(spawnsSent(peer)).toEqual([]);
        expect(await effectRow(db, start.id)).toMatchObject({ state: "dead" });
      });
    },
  );

  it("incident repro: a new process's empty snapshot settles the acked wake and respawns", async () => {
    await withHarness("incident repro", async (db, port) => {
      const s = await seedDormantCoordinator(db);
      const a = await startProcess(port, db, s, { instanceId: crypto.randomUUID(), autoAck: true });
      const start = await wakeForQueuedInput(db, s.runtimeId, s.taskId, s.coordinator.id, a);
      expect(start).toMatchObject({
        ambiguityDetail: { kind: "spawn_ack_without_evidence" },
        dispatchConnectionSeq: 1,
        dispatchInstanceId: a.instanceId,
      });
      expect(a.commands.some(({ command }) => command.type === "SpawnAgent")).toBe(true);

      // A is OOMKilled before it reports anything.
      await closePeer(a, db, s.runtimeId);
      const b = await startProcess(port, db, s, { instanceId: crypto.randomUUID(), autoAck: true });

      await waitFor(async () => (await effectRow(db, start.id)).state === "dead", {
        message: "the lost wake was never settled",
      });
      const parked = await agentRow(db, s.coordinator.id);
      expect(parked).toMatchObject({ state: "errored", pid: null });
      expect(parked.retryNotBefore).toBeInstanceOf(Date);

      // The retry comes due; the runtime pass resumes the parked agent on B.
      await db
        .update(agents)
        .set({ retryNotBefore: new Date(Date.now() - 1_000) })
        .where(eq(agents.id, s.coordinator.id));
      const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
      await resumeRetryParkedAgent(db, { agentId: s.coordinator.id });
      await runEffectSweep(db, { kinds: ["runtime_spawn", "runtime_wake"] });
      const spawnOnB = b.commands.find(({ command }) => command.type === "SpawnAgent");
      expect(spawnOnB).toBeDefined();
      const resumed = await agentRow(db, s.coordinator.id);
      const incarnation = resumed.turnIncarnationId ?? "";
      b.ordered({
        type: "AgentSpawned",
        agentId: String(s.coordinator.id),
        executionGeneration: resumed.executionGeneration,
        spawnIncarnationId: incarnation,
        pid: 4242,
        turnEpoch: 0,
      });
      b.ordered({
        type: "AgentStateChanged",
        agentId: String(s.coordinator.id),
        executionGeneration: resumed.executionGeneration,
        spawnIncarnationId: incarnation,
        turnEpoch: 0,
        state: { newState: "idle" },
      });
      await waitFor(async () => (await agentRow(db, s.coordinator.id)).state === "idle", {
        message: "B never reported the resumed agent idle",
      });
      await runEffectSweep(db, { kinds: ["runtime_input"] });
      await waitFor(
        () =>
          b.commands.some(
            ({ command }) =>
              command.type === "SendInput" && command.text.includes("provider result feedback"),
          ),
        { message: "the queued input never reached B" },
      );
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId)))[0]?.phase,
      ).not.toBe("closed");
    });
  });

  it("same process, acked: a reconnect that omits the agent settles the wake", async () => {
    await withHarness("same process acked", async (db, port) => {
      const s = await seedDormantCoordinator(db);
      const instanceId = crypto.randomUUID();
      const a = await startProcess(port, db, s, { instanceId, autoAck: true });
      const start = await wakeForQueuedInput(db, s.runtimeId, s.taskId, s.coordinator.id, a);
      await closePeer(a, db, s.runtimeId);
      await startProcess(port, db, s, { instanceId, autoAck: true });
      await waitFor(async () => (await effectRow(db, start.id)).state === "dead", {
        message: "the acked wake was never settled",
      });
      expect(await effectRow(db, start.id)).toMatchObject({
        processAbsentAtSeq: 2,
        processAbsentInstanceId: instanceId,
      });
      expect((await agentRow(db, s.coordinator.id)).retryNotBefore).toBeInstanceOf(Date);
    });
  });

  /**
   * A never acks: the command may still sit in A's worker. A reconnects and its
   * snapshot omits the agent, which proves nothing.
   */
  async function unackedStartAcrossSameProcessReconnect(db: Db, port: number) {
    const s = await seedDormantCoordinator(db);
    const instanceId = crypto.randomUUID();
    const a = await startProcess(port, db, s, { instanceId, autoAck: false });
    // The sweeps dispatch the start inline and wait for an ack A never sends.
    const sweep = sweepOwnerlessPendingInputs(db, { runtimeId: s.runtimeId })
      .then(() => runEffectSweep(db, { kinds: ["agent_spawn_request"] }))
      .then(() => runEffectSweep(db, { kinds: ["runtime_spawn", "runtime_wake"] }))
      .catch(() => undefined);
    await waitFor(() => a.commands.some(({ command }) => command.type === "SpawnAgent"), {
      timeout: 15_000,
      message: "SpawnAgent never reached A",
    });
    const [start] = await db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, s.taskId), eq(taskEffects.attemptState, "dispatched")));
    if (!start) throw new Error("missing dispatched start");
    // The connection drops; the same process reconnects with the command unacked.
    await closePeer(a, db, s.runtimeId);
    const reconnected = await startProcess(port, db, s, { instanceId, autoAck: true });
    await sweep;
    const stamped = await effectRow(db, start.id);
    expect(stamped).toMatchObject({
      attemptState: "dispatched",
      dispatchInstanceId: instanceId,
      processAbsentAtSeq: 2,
      processAbsentInstanceId: instanceId,
    });
    expect(["leased", "ambiguous"]).toContain(stamped.state);
    expect(stamped.ambiguityDetail).not.toMatchObject({ kind: "spawn_ack_without_evidence" });
    expect(await settleLostRuntimeCommands(db, { limit: 10 })).toBe(0);
    return { s, start, instanceId, reconnected };
  }

  it("same process, unacked: nothing settles until the exact Starting evidence", async () => {
    await withHarness("same process unacked", async (db, port) => {
      const { s, start, instanceId, reconnected } = await unackedStartAcrossSameProcessReconnect(
        db,
        port,
      );
      expect((await effectRow(db, start.id)).state).not.toBe("dead");
      await closePeer(reconnected, db, s.runtimeId);
      await startProcess(port, db, s, {
        instanceId,
        autoAck: true,
        report: [
          {
            agentId: String(s.coordinator.id),
            executionGeneration: start.executionGeneration ?? 0,
            spawnIncarnationId: start.spawnIncarnationId ?? "",
            turnEpoch: 0,
            state: "starting",
            pid: null,
          },
        ],
      });
      await waitFor(async () => (await effectRow(db, start.id)).state === "succeeded", {
        message: "the Starting evidence never settled the start",
      });
    });
  });

  it("inconclusive stamp, then a new process: the stamp strengthens and the start settles", async () => {
    await withHarness("inconclusive then new process", async (db, port) => {
      const { s, start, reconnected } = await unackedStartAcrossSameProcessReconnect(db, port);
      await closePeer(reconnected, db, s.runtimeId);
      const b = await startProcess(port, db, s, {
        instanceId: crypto.randomUUID(),
        autoAck: true,
      });
      await waitFor(async () => (await effectRow(db, start.id)).state === "dead", {
        message: "the strengthened stamp never settled the start",
      });
      expect(await effectRow(db, start.id)).toMatchObject({
        processAbsentAtSeq: 3,
        processAbsentInstanceId: b.instanceId,
      });
    });
  });

  it("ACK after the snapshot: the dispatcher hook settles the start", async () => {
    await withHarness("ack after snapshot", async (db, port) => {
      const s = await seedDormantCoordinator(db);
      const instanceId = crypto.randomUUID();
      await startProcess(port, db, s, { instanceId, autoAck: true });
      // The ACK resolved on A's socket. Before the dispatcher records it, the
      // same process reconnects and its snapshot commits. Both start
      // dispatch paths record the ACK through `markAmbiguous`; the generic
      // dispatcher calls it inside the task lock, so pause before that lock.
      let stampedWhileLeased: Awaited<ReturnType<typeof effectRow>> | undefined;
      const reconnectBeforeAckRecord = async (effectId: string) => {
        if (stampedWhileLeased !== undefined) return;
        await startProcess(port, db, s, { instanceId, autoAck: true });
        stampedWhileLeased = await effectRow(db, effectId);
      };
      const settlement = await import("@/server/task-state/effects/settlement");
      const originalSettle = settlement.settleEffectOwnerMutation;
      vi.spyOn(settlement, "settleEffectOwnerMutation").mockImplementation(
        async (connection, effect, mutate) => {
          if (effect.effectKind === "runtime_spawn" || effect.effectKind === "runtime_wake") {
            await reconnectBeforeAckRecord(effect.id);
          }
          return originalSettle(connection, effect, mutate);
        },
      );
      const lease = await import("@/server/task-state/effects/lease");
      const originalMarkAmbiguous = lease.markAmbiguous;
      vi.spyOn(lease, "markAmbiguous").mockImplementation(
        async (connection, ref, detail, error) => {
          if ("$client" in connection && detail.kind === "spawn_ack_without_evidence") {
            await reconnectBeforeAckRecord(ref.id);
          }
          return originalMarkAmbiguous(connection, ref, detail, error);
        },
      );
      await sweepOwnerlessPendingInputs(db, { runtimeId: s.runtimeId });
      await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
      await runEffectSweep(db, { kinds: ["runtime_spawn", "runtime_wake"] });
      await withStartEvidence(db, s.runtimeId, s.taskId, () =>
        waitFor(() => stampedWhileLeased, {
          message: "the ACK-record reconnect hook never observed the leased start",
        }),
      );
      expect(stampedWhileLeased).toMatchObject({
        state: "leased",
        attemptState: "dispatched",
        processAbsentAtSeq: 2,
        processAbsentInstanceId: instanceId,
      });
      const effectId = stampedWhileLeased?.id ?? "";
      await withStartEvidence(db, s.runtimeId, s.taskId, () =>
        waitFor(async () => (await effectRow(db, effectId)).state === "dead", {
          message: "the post-snapshot ACK never settled dead",
        }),
      );
      expect(await effectRow(db, effectId)).toMatchObject({
        state: "dead",
        ambiguityDetail: { kind: "spawn_ack_without_evidence" },
      });
      expect((await agentRow(db, s.coordinator.id)).retryNotBefore).toBeInstanceOf(Date);
    });
  });

  it("protocol ahead: an old runtime is refused without writes, the updated one recovers", async () => {
    await withHarness("protocol ahead", async (db, port) => {
      const s = await seedDormantCoordinator(db);
      const a = await startProcess(port, db, s, { instanceId: crypto.randomUUID(), autoAck: true });
      const start = await wakeForQueuedInput(db, s.runtimeId, s.taskId, s.coordinator.id, a);
      await closePeer(a, db, s.runtimeId);
      const before = {
        effect: await effectRow(db, start.id),
        agent: await agentRow(db, s.coordinator.id),
        runtime: await runtimeRow(db, s.runtimeId),
      };
      const old = await connectPeer(port, s, {
        instanceId: crypto.randomUUID(),
        autoAck: true,
        protocolVersion: RUNTIME_PROTOCOL_VERSION - 1,
      });
      await waitFor(() => old.ws.readyState === WebSocket.CLOSED, {
        message: "the old protocol Handshake was not refused",
      });
      expect(old.commands).toEqual([]);
      expect(old.ackedCommands).toEqual([]);
      expect({
        effect: await effectRow(db, start.id),
        agent: await agentRow(db, s.coordinator.id),
        runtime: await runtimeRow(db, s.runtimeId),
      }).toEqual(before);

      await startProcess(port, db, s, { instanceId: crypto.randomUUID(), autoAck: true });
      await waitFor(async () => (await effectRow(db, start.id)).state === "dead", {
        message: "the updated runtime did not recover the lost wake",
      });
      expect((await agentRow(db, s.coordinator.id)).retryNotBefore).toBeInstanceOf(Date);
    });
  });
  it("first-start retry: an acked retry with no later snapshot waits for evidence", async () => {
    await withHarness("first start retry", async (db, port) => {
      const s = await seedFirstStart(db);
      const a = await startProcess(port, db, s, {
        instanceId: crypto.randomUUID(),
        autoAck: true,
      });
      const spawn = await dispatchFirstStart(db, s);
      expect(await effectRow(db, spawn.id)).toMatchObject({
        state: "ambiguous",
        ambiguityDetail: { kind: "spawn_ack_without_evidence" },
        dispatchInstanceId: a.instanceId,
      });

      await closePeer(a, db, s.runtimeId);
      const b = await startProcess(port, db, s, {
        instanceId: crypto.randomUUID(),
        autoAck: true,
      });
      await waitFor(async () => (await effectRow(db, spawn.id)).state === "pending", {
        message: "the lost first start was never re-armed",
      });
      const rearmed = await effectRow(db, spawn.id);
      expect(rearmed).toMatchObject({
        payload: { firstStart: true, transientRetries: 1 },
        processAbsentAtSeq: null,
      });

      await db
        .update(runtimes)
        .set({ connectionLeaseAt: rearmed.availableAt })
        .where(eq(runtimes.id, s.runtimeId));
      await runEffectSweep(db, { effectIds: [spawn.id], now: rearmed.availableAt });
      const retried = await effectRow(db, spawn.id);
      expect(retried).toMatchObject({
        state: "ambiguous",
        ambiguityDetail: { kind: "spawn_ack_without_evidence" },
        dispatchConnectionSeq: 2,
        dispatchInstanceId: b.instanceId,
        processAbsentAtSeq: null,
        processAbsentInstanceId: null,
      });
      expect(await settleLostRuntimeCommands(db, { limit: 10 })).toBe(0);
      expect((await effectRow(db, spawn.id)).state).toBe("ambiguous");

      b.ordered({
        type: "AgentSpawned",
        agentId: String(s.coordinator.id),
        executionGeneration: retried.executionGeneration,
        spawnIncarnationId: retried.spawnIncarnationId,
        pid: 4343,
        turnEpoch: 0,
      });
      await waitFor(async () => (await effectRow(db, spawn.id)).state === "succeeded", {
        message: "AgentSpawned never settled the retried first start",
      });
    });
  });

  it("a lease that expires after the lost-start read leaves the start to the next session", async () => {
    await withHarness("lost start stale after read", async (db, port) => {
      const s = await seedFirstStart(db);
      const a = await startProcess(port, db, s, {
        instanceId: crypto.randomUUID(),
        autoAck: true,
      });
      const spawn = await dispatchFirstStart(db, s);
      await closePeer(a, db, s.runtimeId);
      // Process B holds the next connection through another replica; its
      // snapshot omitted the start.
      const seq = ((await runtimeRow(db, s.runtimeId)).activeConnectionSeq ?? 0) + 1;
      const instanceB = crypto.randomUUID();
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: crypto.randomUUID(),
          activeConnectionSeq: seq,
          activeInstanceId: instanceB,
          connectionLeaseAt: sql`date_trunc('milliseconds', now())`,
          capabilities: [],
        })
        .where(eq(runtimes.id, s.runtimeId));
      expect(
        await db.transaction((tx) =>
          stampRuntimeCommandProcessAbsence(tx, {
            runtimeId: s.runtimeId,
            connectionSeq: seq,
            instanceId: instanceB,
            reported: [],
          }),
        ),
      ).toEqual([spawn.id]);

      // The gate holder lets the settle read a fresh lease, then expires it.
      const holder = await env.session("lost start gate holder");
      const settler = await env.session("lost start settler");
      const holding = barrier();
      const hold = barrier();
      const held = holder.db.transaction(async (tx) => {
        await lockRuntimeAuthorityGates(tx, [s.runtimeId], "update");
        holding.release();
        await hold.wait;
        await tx
          .update(runtimes)
          .set({
            connectionLeaseAt: sql`date_trunc('milliseconds', now()) - interval '120 seconds'`,
          })
          .where(eq(runtimes.id, s.runtimeId));
      });
      const settleStart = vi.spyOn(runtimeSignals, "settleLostRuntimeStart");
      try {
        await holding.wait;
        const settled = settleLostRuntimeCommands(settler.db, {
          runtimeId: s.runtimeId,
          limit: 10,
        });
        void Promise.allSettled([settled]);
        await env.waitUntilBlocked(settler);
        hold.release();
        await held;
        expect(await settled).toBe(0);
        expect(settleStart).toHaveBeenCalledOnce();
        await expect(settleStart.mock.results[0]?.value).resolves.toBe("session_expired");
        expect((await effectRow(db, spawn.id)).state).toBe("ambiguous");
      } finally {
        hold.release();
        await held.catch(() => undefined);
        await Promise.all([holder.end(), settler.end()]);
      }

      // A live session settles it.
      await db
        .update(runtimes)
        .set({ connectionLeaseAt: sql`date_trunc('milliseconds', now())` })
        .where(eq(runtimes.id, s.runtimeId));
      expect(await settleLostRuntimeCommands(db, { runtimeId: s.runtimeId, limit: 10 })).toBe(1);
      expect((await effectRow(db, spawn.id)).state).toBe("pending");
    });
  });

  it("replacement race: a new incarnation before the repair still settles the lost input", async () => {
    await withHarness("replacement race", async (db, port, idle) => {
      const s = await seedDormantCoordinator(db);
      const a = await startProcess(port, db, s, { instanceId: crypto.randomUUID(), autoAck: true });
      const oldIncarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ state: "idle", pid: 4141, turnIncarnationId: oldIncarnation })
        .where(eq(agents.id, s.coordinator.id));
      const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      const [input] = await db
        .insert(taskEffects)
        .values({
          id: ulid(),
          taskId: s.taskId,
          effectKind: "runtime_input",
          target: String(s.coordinator.id),
          runtimeId: s.runtimeId,
          agentId: String(s.coordinator.id),
          executionGeneration: 1,
          spawnIncarnationId: oldIncarnation,
          turnEpoch: 0,
          originCycle: state?.cycle ?? 0,
          payload: { input: "continue" },
          state: "ambiguous",
          attemptState: "dispatched",
          dispatchedAt: new Date(),
          ambiguousAt: new Date(),
          dispatchConnectionSeq: 1,
          dispatchInstanceId: a.instanceId,
        })
        .returning();
      if (!input) throw new Error("missing runtime_input");

      // After B's snapshot commits and before the repair runs, the ownerless
      // sweep replaces the agent on B.
      let replacedBeforeRepair: string | null | undefined;
      const lost = await import("@/server/engine/lost-runtime-commands");
      const originalSettle = lost.settleLostRuntimeCommands;
      vi.spyOn(lost, "settleLostRuntimeCommands").mockImplementation(async (connection, opts) => {
        if (replacedBeforeRepair === undefined && opts.runtimeId === s.runtimeId) {
          await sweepOwnerlessPendingInputs(db, { runtimeId: s.runtimeId });
          await runEffectSweep(db, { kinds: ["agent_spawn_request"] });
          await runEffectSweep(db, { kinds: ["runtime_spawn", "runtime_wake"] });
          replacedBeforeRepair = (await agentRow(db, s.coordinator.id)).turnIncarnationId;
        }
        return originalSettle(connection, opts);
      });

      await closePeer(a, db, s.runtimeId);
      await startProcess(port, db, s, { instanceId: crypto.randomUUID(), autoAck: true });
      await idle();
      expect(replacedBeforeRepair).toBeTruthy();
      expect(replacedBeforeRepair).not.toBe(oldIncarnation);
      expect(await effectRow(db, input.id)).toMatchObject({
        state: "dead",
        lastError: "runtime lost the target process",
      });
      const continues = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `lost-input:${input.id}`));
      expect(continues).toHaveLength(1);
    });
  });

  it("atomicity: a failed coordinator-loss close commits nothing, the due job then settles it", async () => {
    await withHarness("atomicity", async (db, port, idle) => {
      const s = await seedFirstStart(db);
      const a = await startProcess(port, db, s, {
        instanceId: crypto.randomUUID(),
        autoAck: true,
      });
      const spawn = await dispatchFirstStart(db, s);
      await db
        .update(taskEffects)
        .set({
          payload: sql`${taskEffects.payload} || jsonb_build_object('transientRetries', ${FIRST_START_TRANSIENT_RETRY_LIMIT}::int)`,
        })
        .where(eq(taskEffects.id, spawn.id));
      const terminal = await import("@/server/engine/close-transition");
      const close = vi
        .spyOn(terminal, "claimTaskCloseTransition")
        .mockRejectedValueOnce(new Error("injected terminal failure"));

      await closePeer(a, db, s.runtimeId);
      const b = await startProcess(port, db, s, { instanceId: crypto.randomUUID(), autoAck: true });
      await idle();
      expect(close).toHaveBeenCalled();
      expect(await effectRow(db, spawn.id)).toMatchObject({
        state: "ambiguous",
        attemptState: "dispatched",
        processAbsentAtSeq: 2,
        processAbsentInstanceId: b.instanceId,
      });
      const [open] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      expect(open?.phase).not.toBe("closed");

      expect(await settleLostRuntimeCommands(db, { limit: 10 })).toBe(1);
      expect((await effectRow(db, spawn.id)).state).toBe("dead");
      const [closed] = await db.select().from(taskStates).where(eq(taskStates.taskId, s.taskId));
      expect(closed).toMatchObject({ phase: "closed", outcome: "error" });
    });
  });
});

async function startFixtureTask(
  db: Parameters<typeof spawnCoordinatorAndDeliverTask>[0],
  input: { taskId: string; runtimeId: string },
) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, input.taskId));
  const config = (await readScheduledDispatchConfigurations(db, [input.taskId])).get(input.taskId);
  const [existingAgent] = await db
    .select()
    .from(agents)
    .where(and(eq(agents.taskId, input.taskId), eq(agents.wireName, "coordinator")));
  if (!task || !config) throw new Error("First-start fixture configuration missing");
  return spawnCoordinatorAndDeliverTask(db, {
    task,
    project: config.project,
    coordinatorRoleId: config.coordinatorRole.id,
    rt: { id: input.runtimeId },
    spawnConfig: await resolveCoordinatorStartConfig(
      db,
      task,
      config.workflow,
      config.coordinatorRole,
    ),
    autoResumeOnQuota: false,
    action: { commandId: `test-start:${input.taskId}` },
    ingress: "browser",
    ...(existingAgent ? { existingAgent } : {}),
  });
}
