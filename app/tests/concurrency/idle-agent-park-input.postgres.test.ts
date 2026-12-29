import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS } from "@/server/engine/idle-agent-rest";
import { retireAgent } from "@/server/engine/agent-retire";
import type { JsonObject } from "@/lib/json-value";
import type { AgentLifecycleEventPayload } from "@/lib/lifecycle-events";
import { setTestDb, type AppDb } from "@/server/db/client";
import { dbNow } from "@/server/db/sql-clock";
import {
  agents,
  appRelations,
  pendingAgentInputs,
  roles,
  runtimes,
  schedulerWakeups,
  taskEffects,
  tasks,
  taskStates,
  validations,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { deliverOrQueueToAgent, dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import * as documentManifest from "@/server/engine/document-manifest";
import { defaultDormancyDeps, initiateDormancyDream } from "@/server/engine/dormancy";
import * as eventPublisher from "@/server/engine/events";
import {
  idleAgentProcessDeadline,
  idleProcessEligible,
  requestIdleParkRescheduleInTx,
  sweepIdleAgentProcesses,
} from "@/server/engine/idle-agent-park";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { armAgentSpawnRepairInTransaction } from "@/server/engine/spawn-repair";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import * as runtimeCommands from "@/server/runtime/commands";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import * as runtimeConnection from "@/server/runtime/connection";
import {
  authorityForRuntime,
  markRuntimeReady,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { dispatchRuntimeSpawnEffectById } from "@/server/task-state/effects/runtime-spawn";
import { settleExactRuntimeSpawnEffectFromEvidence } from "@/server/task-state/effects/runtime-spawn-settlement";
import {
  admitRuntimeLiveTransitions,
  admitRuntimeSlots,
  lockRuntimeCapacity,
  RuntimeCapacityExhaustedError,
  type AgentLiveCapacityPolicy,
} from "@/server/task-state/runtime-capacity";
import { eligibleRuntimeStartDemandSql } from "@/server/task-state/runtime-start-demand";
import type { Tx } from "@/server/task-state/tx";
import { and, eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  runPostgresCleanup,
  trackPostgresPoolClosure,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { checkedSpyOn, runSendBoundary } from "../helpers/runtime-command-mocks";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import { createTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";
import {
  identifiedRuntimeSignal,
  TEST_STREAM_EPOCH,
  testSignalContext,
} from "../helpers/runtime-signal";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

describePostgres("idle process park and input commit-order fences", () => {
  let env: PostgresTestEnv;
  let actor: PostgresSession;
  let parker: PostgresSession;
  let holder: PostgresSession;
  const wire = vi.fn<(command: Parameters<typeof sendRuntimeCommand>[1]) => void>();

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "idle-park-input", schema: { kind: "app" } });
    actor = await env.session("input and runtime evidence");
    parker = await env.session("TTL park and stop dispatch");
    holder = await env.session("competing lifecycle owner");
    setTestDb(actor.db);
  }, 180_000);
  beforeEach(async () => {
    await flushBackgroundWork();
    resetRuntimeConnectionsForTests();
    await actor.db.update(agents).set({ state: "unknown", pid: null, runtimeIdleSince: null });
    wire.mockClear();
    const runtimeFixture = currentRuntimeConnectionMock(runtimeConnection);
    vi.mocked(authorityForRuntime).mockImplementation(runtimeFixture.authorityForRuntime);
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(true);
    runtimeCommand.mockReset().mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        wire(args[1]);
      });
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
  });
  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    await env.destroy();
  });

  async function row(id: number, db: AppDb = actor.db) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, id));
    if (!agent) throw new Error("missing agent");
    return agent;
  }
  async function appendTx(tx: Tx, id: number, payload: AgentLifecycleEventPayload) {
    const [agent] = await tx.select().from(agents).where(eq(agents.id, id));
    if (!agent) throw new Error("missing agent");
    return appendAndProjectAgentLifecycle(tx, {
      taskId: agent.taskId,
      agentId: id,
      previousLifecycleEventId: agent.lastLifecycleEventId,
      dedupeKey: ulid(),
      source: "system",
      payload,
    });
  }
  async function append(id: number, payload: AgentLifecycleEventPayload, db: AppDb = actor.db) {
    return db.transaction((tx) => appendTx(tx, id, payload));
  }
  async function seed() {
    const s = await scaffoldTask(actor.db, {
      freezeGitExecution: true,
      coordinatorState: "working",
      workerState: "unknown",
    });
    if (!s.worker) throw new Error("missing worker");
    const { runtimeId } = await createTestRuntime(actor.db, {
      accountId: s.accountId,
    });
    await actor.db
      .update(runtimes)
      .set({
        status: "connected",
        connectionLeaseAt: new Date(),
        activeConnectionId: `test:${runtimeId}`,
        activeConnectionSeq: 1,
        lastUsageProbeAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    await setRuntimeStateStream(actor.db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
    markRuntimeReady(runtimeId, `test:${runtimeId}`, 1);
    await actor.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
    vi.mocked(authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, `test:${id}`, 1),
    );
    const identity = {
      agentId: s.worker.id,
      runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: crypto.randomUUID(),
    };
    const now = new Date();
    const idleSince = new Date(now.getTime() - 125_000);
    await append(identity.agentId, { type: "AgentLifecycleSpawnRequested", ...identity });
    await append(identity.agentId, {
      type: "AgentLifecycleSpawned",
      ...identity,
      pid: 123,
      turnEpoch: 1,
    });
    await append(identity.agentId, {
      type: "AgentLifecycleStateChanged",
      ...identity,
      state: "idle",
      turnEpoch: 1,
      runtimeObservedAt: idleSince.toISOString(),
    });
    await actor.db
      .update(agents)
      .set({
        sessionId: `session-${String(identity.agentId)}`,
        promptSnapshot: "retained worker prompt",
        promptSnapshotFingerprint: {
          version: 1,
          audience: "worker",
          agentConfig: { type: "claude", model: "opus", effort: null },
        },
        restartAttempts: 3,
        autoStartCount: AUTO_START_MAX,
      })
      .where(eq(agents.id, identity.agentId));
    return { ...s, id: identity.agentId, identity, runtimeId, now, idleSince };
  }
  type Seed = Awaited<ReturnType<typeof seed>>;
  const park = (s: Seed) =>
    sweepIdleAgentProcesses(s.now, {
      db: parker.db,
      isRuntimeConnected: () => true,
      dispatch: async () => {
        /* Keep admission separate from stop dispatch in race tests. */
      },
    });
  const deliver = (s: Seed, payload = "durable assignment") =>
    deliverOrQueueToAgent(actor.db, {
      taskId: s.taskId,
      targetAgentId: s.id,
      payload,
      kind: "review_notice",
      interruptAfterInput: false,
    });
  const commands = (type: string) =>
    wire.mock.calls.map(([command]) => command).filter((command) => command.type === type);
  async function inputRows(s: Seed) {
    return env.readCommitted<{
      payload: string;
      dispatch_claimed_at: Date | null;
      delivery_attempt_id: string | null;
    }>(
      "SELECT payload, dispatch_claimed_at, delivery_attempt_id FROM pending_agent_inputs WHERE target_agent_id=$1",
      [s.id],
    );
  }
  async function effectRows(s: Seed) {
    return env.readCommitted<{
      id: string;
      effect_kind: string;
      state: string;
      payload: JsonObject;
      spawn_incarnation_id: string | null;
      last_error: string | null;
    }>(
      "SELECT id,effect_kind,state,payload,spawn_incarnation_id,last_error FROM task_effects WHERE task_id=$1 AND (agent_id=$2 OR effect_kind='agent_spawn_request')",
      [s.taskId, String(s.id)],
    );
  }
  async function signal(
    s: Seed,
    type: "working" | "exit",
    deliveryId?: string,
    deferReceiptEffects = false,
  ) {
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    return handleRuntimeSignal(
      identifiedRuntimeSignal(
        type === "exit"
          ? {
              type: "AgentExited",
              agentId: String(s.id),
              executionGeneration: 0,
              spawnIncarnationId: s.identity.spawnIncarnationId,
              exitCode: 0,
              signal: null,
              exitReason: "stopped",
            }
          : {
              type: "AgentStateChanged",
              agentId: String(s.id),
              executionGeneration: 0,
              spawnIncarnationId: s.identity.spawnIncarnationId,
              turnEpoch: 2,
              state: { newState: "working" },
              ...(deliveryId ? { startedDeliveryId: deliveryId } : {}),
            },
      ),
      testSignalContext({
        runtimeId: s.runtimeId,
        connectionId: `test:${s.runtimeId}`,
        signalId: crypto.randomUUID(),
        deferReceiptEffects,
        sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
      }),
    );
  }
  /** The started process reports AgentSpawned, then its first Idle. */
  async function spawned(s: Seed, spawnIncarnationId: string) {
    const { handleRuntimeSignal } = await import("@/server/runtime/signals");
    const context = () =>
      testSignalContext({
        runtimeId: s.runtimeId,
        connectionId: `test:${s.runtimeId}`,
        signalId: crypto.randomUUID(),
        sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
      });
    const identity = {
      agentId: String(s.id),
      executionGeneration: 0,
      spawnIncarnationId,
      turnEpoch: 0,
    };
    await handleRuntimeSignal(
      identifiedRuntimeSignal({ type: "AgentSpawned", ...identity, pid: 556 }),
      context(),
    );
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentStateChanged",
        ...identity,
        state: { newState: "idle" },
      }),
      context(),
    );
  }
  async function finishResume(s: Seed, expectedInput: string) {
    await flushBackgroundWork();
    await runEffectSweep(actor.db, { kinds: ["db_repair", "agent_spawn_request"] });
    const effects = await effectRows(s);
    const requests = effects.filter(
      (e) =>
        e.effect_kind === "agent_spawn_request" &&
        e.last_error !== "no undelivered input is waiting",
    );
    const children = effects.filter((e) => e.effect_kind === "runtime_spawn");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.payload).toMatchObject({ restartBudget: "none" });
    expect(children).toHaveLength(1);
    const child = children[0];
    if (!child?.spawn_incarnation_id) throw new Error("missing resume child");
    const resumeInputs = () =>
      commands("SendInput").filter(
        (command) =>
          command.type === "SendInput" &&
          command.expectedSpawnIncarnationId === child.spawn_incarnation_id,
      );
    expect(child.payload).toMatchObject({ restartBudget: "none" });
    if (child.state === "pending") await dispatchRuntimeSpawnEffectById(actor.db, child.id);
    expect(await dispatchRuntimeSpawnEffectById(actor.db, child.id)).toBe("stale");
    expect(commands("SpawnAgent")).toHaveLength(1);
    expect(commands("SpawnAgent")[0]).toMatchObject({
      sessionId: `session-${String(s.id)}`,
      initialPrompt: "retained worker prompt",
    });
    expect(
      await env.readCommitted(
        "SELECT execution_generation,restart_attempts,auto_start_count,stop_reason FROM agents WHERE id=$1",
        [s.id],
      ),
    ).toMatchObject([
      {
        execution_generation: 0,
        restart_attempts: 3,
        auto_start_count: AUTO_START_MAX,
        stop_reason: null,
      },
    ]);
    // The accepted ACK is not process evidence: input waits for AgentSpawned.
    expect(resumeInputs()).toEqual([]);
    await append(s.id, {
      type: "AgentLifecycleSpawned",
      ...s.identity,
      spawnIncarnationId: child.spawn_incarnation_id,
      pid: 555,
      turnEpoch: 0,
    });
    expect(
      await settleExactRuntimeSpawnEffectFromEvidence(actor.db, child.id, {
        runtimeId: s.runtimeId,
        agentId: s.id,
        executionGeneration: 0,
        spawnIncarnationId: child.spawn_incarnation_id,
      }),
    ).toBe(true);
    await append(s.id, {
      type: "AgentLifecycleStateChanged",
      ...s.identity,
      spawnIncarnationId: child.spawn_incarnation_id,
      state: "idle",
      turnEpoch: 0,
    });
    await dispatchPendingInputsForAgent(actor.db, s.id);
    await dispatchPendingInputsForAgent(actor.db, s.id);
    expect(resumeInputs()).toHaveLength(1);
    expect(resumeInputs()[0]).toMatchObject({
      text: expectedInput,
      expectedSpawnIncarnationId: child.spawn_incarnation_id,
    });
    // Working is the delivery receipt. It deletes the claimed row exactly once.
    const [pending] = await inputRows(s);
    if (!pending?.delivery_attempt_id) throw new Error("missing delivery claim");
    const { consumeDeliveredInput } = await import("@/server/engine/pending-input-outbox");
    expect(
      await consumeDeliveredInput(actor.db, {
        agentId: s.id,
        executionGeneration: 0,
        spawnIncarnationId: child.spawn_incarnation_id,
        deliveryAttemptId: pending.delivery_attempt_id,
      }),
    ).toBe(true);
    expect(await inputRows(s)).toEqual([]);
  }

  async function holdTask(s: Seed, mutate?: (tx: Tx) => Promise<void>) {
    const held = barrier();
    const release = barrier();
    const done = holder.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT id FROM tasks WHERE id=${s.taskId} FOR UPDATE`);
      await mutate?.(tx);
      held.release();
      await release.wait;
    });
    await held.wait;
    return {
      release: () => {
        release.release();
      },
      done,
    };
  }

  it.each(["resume_first", "sweep_first"] as const)(
    "a due SpawnFailed retry has exactly one owner after concurrent resume and ownerless sweep, %s",
    async (order) => {
      const s = await seed();
      await actor.db
        .update(agents)
        .set({ restartAttempts: 0, autoStartCount: 0 })
        .where(eq(agents.id, s.id));
      const parked = await park(s);
      await runEffectSweep(parker.db, { effectIds: parked.effectIds });
      await signal(s, "exit");
      await runEffectSweep(actor.db, { kinds: ["db_repair"] });
      await deliver(s);
      await runEffectSweep(actor.db, { kinds: ["agent_spawn_request"] });
      await runEffectSweep(actor.db, { kinds: ["runtime_spawn"] });
      const failed = await row(s.id);
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "SpawnFailed",
          agentId: String(s.id),
          executionGeneration: failed.executionGeneration,
          spawnIncarnationId: failed.turnIncarnationId,
          error: "git fetch returned 503",
          errorClass: "transient",
        }),
        testSignalContext({
          runtimeId: s.runtimeId,
          connectionId: `test:${s.runtimeId}`,
          signalId: crypto.randomUUID(),
          sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
        }),
      );
      const due = new Date(Date.now() - 1);
      await actor.db.update(agents).set({ retryNotBefore: due }).where(eq(agents.id, s.id));
      wire.mockClear();
      const { resumeRetryParkedAgent } = await import("@/server/engine/scheduled-dispatch");
      const { sweepOwnerlessPendingInputs } = await import("@/server/engine/pending-input-outbox");
      const gate = await holdTask(s);
      const firstSession = order === "resume_first" ? parker : actor;
      const secondSession = order === "resume_first" ? actor : parker;
      const first =
        order === "resume_first"
          ? resumeRetryParkedAgent(parker.db, { agentId: s.id, now: new Date() })
          : sweepOwnerlessPendingInputs(actor.db, { runtimeId: s.runtimeId });
      let second:
        | ReturnType<typeof resumeRetryParkedAgent>
        | ReturnType<typeof sweepOwnerlessPendingInputs>
        | undefined;
      try {
        await env.waitUntilBlocked(firstSession);
        second =
          order === "resume_first"
            ? sweepOwnerlessPendingInputs(actor.db, { runtimeId: s.runtimeId })
            : resumeRetryParkedAgent(parker.db, { agentId: s.id, now: new Date() });
        await env.waitUntilBlocked(secondSession);
      } finally {
        gate.release();
      }
      await gate.done;
      await Promise.all([first, second]);
      await runEffectSweep(actor.db, { kinds: ["agent_spawn_request"] });
      await runEffectSweep(actor.db, { kinds: ["runtime_spawn", "runtime_wake"] });
      const owners = (await effectRows(s)).filter(
        (e) =>
          ["runtime_spawn", "runtime_wake"].includes(e.effect_kind) &&
          ["pending", "leased", "ambiguous"].includes(e.state),
      );
      expect(owners).toHaveLength(1);
      expect(owners[0]?.spawn_incarnation_id).not.toBe(failed.turnIncarnationId);
      expect(commands("SpawnAgent")).toHaveLength(1);
      expect((await row(s.id)).retryNotBefore).toBeNull();
    },
  );

  it("input Working commits first: the blocked park rechecks and cannot stop the process", async () => {
    const s = await seed();
    await deliver(s);
    const gate = await holdTask(s, async (tx) => {
      await appendTx(tx, s.id, {
        type: "AgentLifecycleStateChanged",
        ...s.identity,
        state: "working",
        turnEpoch: 2,
      });
    });
    const parking = park(s);
    try {
      expect(await env.waitUntilBlocked(parker)).toContain(holder.pid);
      expect(
        (await env.readCommitted("SELECT state FROM agents WHERE id=$1", [s.id]))[0]?.state,
      ).toBe("idle");
    } finally {
      gate.release();
    }
    await gate.done;
    expect((await parking).parkedAgentIds).toEqual([]);
    expect(await effectRows(s)).toEqual([]);
    expect(commands("StopAgent")).toEqual([]);
    expect(
      (
        await env.readCommitted("SELECT state,runtime_idle_since FROM agents WHERE id=$1", [s.id])
      )[0],
    ).toMatchObject({ state: "working", runtime_idle_since: null });
  });

  it.each(["exit_after_input", "exit_during_input"] as const)(
    "stop dispatched first: input under contention starts one process and delivers once, %s",
    async (order) => {
      const s = await seed();
      const parked = await park(s);
      expect(parked.parkedAgentIds).toEqual([s.id]);
      await runEffectSweep(parker.db, { effectIds: parked.effectIds });
      const gate = await holdTask(s);
      const input = deliver(s);
      void Promise.allSettled([input]);
      // The stopped process's exit races the blocked input admission.
      const exited = order === "exit_during_input" ? signal(s, "exit", undefined, true) : undefined;
      if (exited) void Promise.allSettled([exited]);
      try {
        expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);
        expect(await inputRows(s)).toEqual([]);
      } finally {
        gate.release();
      }
      await gate.done;
      expect(await input).toEqual({ outcome: "queued" });
      // The dispatched stop does not hold the input: its rest is handed off and
      // one start owner is armed before any exit arrives.
      const owners = (await effectRows(s)).filter((e) => e.effect_kind === "agent_spawn_request");
      expect(owners).toHaveLength(1);
      const receipt = exited ? await exited : await signal(s, "exit", undefined, true);
      await receipt.effects?.();
      await finishResume(s, "durable assignment");
    },
  );

  it("new input cancels a leased unsent stop and survives a second sweep before delivery", async () => {
    const s = await seed();
    const parked = await park(s);
    const stopReady = barrier();
    const releaseStop = barrier();
    const inputReady = barrier();
    const releaseInput = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "StopAgent") {
        stopReady.release();
        await releaseStop.wait;
      }
      if (args[1].type === "SendInput") {
        inputReady.release();
        await releaseInput.wait;
      }
      await runSendBoundary(args, () => {
        wire(args[1]);
      });
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    const stopping = runEffectSweep(parker.db, { effectIds: parked.effectIds });
    await stopReady.wait;
    const input = deliver(s);
    try {
      await inputReady.wait;
      const owner = await row(s.id, holder.db);
      expect(owner.stopReason).toBeNull();
      expect(owner.runtimeIdleSince).toEqual(s.idleSince);
      expect(owner.idleRestInputGraceUntil).not.toBeNull();
      expect((await park(s)).effectIds).toEqual([]);
      releaseStop.release();
      await stopping;
      expect(commands("StopAgent")).toEqual([]);
      expect(commands("SendInput")).toEqual([]);
    } finally {
      releaseInput.release();
      releaseStop.release();
    }
    expect(await input).toEqual({ outcome: "sent" });
    expect(commands("SendInput")).toHaveLength(1);
    expect(commands("SpawnAgent")).toEqual([]);
  });

  it("relocates marked input refused by the final send fence and hands the admitted stop to one start", async () => {
    const s = await seed();
    const inputId = ulid();
    await actor.db.insert(taskEffects).values({
      id: inputId,
      taskId: s.taskId,
      originCycle: 1,
      effectKind: "runtime_input",
      target: String(s.id),
      agentId: String(s.id),
      runtimeId: s.runtimeId,
      executionGeneration: 0,
      spawnIncarnationId: s.identity.spawnIncarnationId,
      payload: { input: "continue after marked refusal" },
    });
    const marked = barrier();
    const releaseSend = barrier();
    const sending = runEffectSweep(actor.db, {
      effectIds: [inputId],
      afterRuntimeDispatchMarked: async () => {
        marked.release();
        await releaseSend.wait;
      },
    });
    let parked: Awaited<ReturnType<typeof park>>;
    try {
      await marked.wait;
      const [input] = await parker.db.select().from(taskEffects).where(eq(taskEffects.id, inputId));
      expect(input).toMatchObject({ state: "leased", attemptState: "dispatched" });
      expect(input?.dispatchedAt).toBeInstanceOf(Date);
      parked = await park(s);
      expect(parked.parkedAgentIds).toContain(s.id);
      expect(await inputRows(s)).toEqual([]);
    } finally {
      releaseSend.release();
    }
    await sending;
    await flushBackgroundWork();
    // Relocation never cancels the admitted stop; the owed input hands the
    // rest off to a start instead of waiting for the stop's exit, so nothing
    // reaches the stopped process.
    expect(
      commands("SendInput").filter(
        (command) =>
          command.type === "SendInput" &&
          command.expectedSpawnIncarnationId === s.identity.spawnIncarnationId,
      ),
    ).toEqual([]);
    expect(await row(s.id)).toMatchObject({ idleRestInputGraceUntil: null, pid: null });
    const [input] = await actor.db.select().from(taskEffects).where(eq(taskEffects.id, inputId));
    expect(input).toMatchObject({ state: "dead", leaseToken: null });
    const pending = await inputRows(s);
    expect(pending).toHaveLength(1);
    expect(pending[0]?.payload).toBe("continue after marked refusal");
    // The unsent stop is fenced to the handed-off process: the start replaces it.
    await runEffectSweep(parker.db, { effectIds: parked.effectIds });
    expect(commands("StopAgent")).toEqual([]);
    await finishResume(s, "continue after marked refusal");
  });

  it("grants input grace using the current host timeout and preserves that deadline after an edit", async () => {
    const s = await seed();
    expect((await park(s)).parkedAgentIds).toEqual([s.id]);
    await actor.db
      .update(runtimes)
      .set({ agentIdleTimeoutSeconds: 75 })
      .where(eq(runtimes.id, s.runtimeId));
    const cancellationAt = await actor.db.transaction(async (tx) => {
      const result = await tx.execute<{ clock: string }>(sql`SELECT ${dbNow()} AS clock`);
      const [clock] = result.rows;
      if (!clock) throw new Error("missing transaction clock");
      await insertPendingAgentInput(
        tx,
        {
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.id,
          payload: "continue",
          kind: "review_notice",
        },
        { emit: { kind: "review_notice" } },
      );
      return new Date(clock.clock);
    });
    const deadline = new Date(cancellationAt.getTime() + 75_000);
    expect(await row(s.id)).toMatchObject({ idleRestInputGraceUntil: deadline, stopReason: null });
    await actor.db
      .update(runtimes)
      .set({ agentIdleTimeoutSeconds: 30 })
      .where(eq(runtimes.id, s.runtimeId));
    expect((await row(s.id)).idleRestInputGraceUntil).toEqual(deadline);
    expect(await idleAgentProcessDeadline(actor.db, s.runtimeId, s.now)).toEqual(deadline);
  });

  it("cancellation rolls back and duplicate or relocated input cannot renew bounded grace", async () => {
    const s = await seed();
    const parked = await park(s);
    const id = ulid();
    const insert = (tx: Tx, relocation = false) =>
      insertPendingAgentInput(
        tx,
        {
          id,
          taskId: s.taskId,
          targetAgentId: s.id,
          payload: "held input",
          kind: "review_notice",
        },
        { emit: { kind: "review_notice" } },
        { ignoreConflict: true, idleRestRelocation: relocation },
      );
    await expect(
      actor.db.transaction(async (tx) => {
        await insert(tx);
        throw new Error("rollback input");
      }),
    ).rejects.toThrow("rollback input");
    expect((await row(s.id)).stopReason).toBe("idle_ttl");
    expect((await effectRows(s)).find((e) => e.id === parked.effectIds[0])?.state).toBe("pending");
    await actor.db.transaction((tx) => insert(tx));
    const owner = await row(s.id);
    const deadline = owner.idleRestInputGraceUntil;
    if (!deadline) throw new Error("missing grace");
    await actor.db.transaction((tx) => insert(tx));
    expect((await row(s.id)).idleRestInputGraceUntil).toEqual(deadline);
    await actor.db
      .update(pendingAgentInputs)
      .set({ documentManifest: [] })
      .where(eq(pendingAgentInputs.id, id));
    const prepare = vi
      .spyOn(documentManifest, "prepareFrozenDocumentManifestRefs")
      .mockRejectedValueOnce(new Error("preparation unavailable"));
    try {
      expect(await dispatchPendingInputsForAgent(actor.db, s.id)).toBe("failed");
    } finally {
      prepare.mockRestore();
    }
    expect((await row(s.id)).idleRestInputGraceUntil).toEqual(deadline);
    expect(await idleAgentProcessDeadline(actor.db, s.runtimeId, s.now)).toEqual(deadline);
    expect(idleProcessEligible(owner, 120, new Date(deadline.getTime() - 1), () => true)).toBe(
      false,
    );
    expect(idleProcessEligible(owner, 120, deadline, () => true)).toBe(true);
    const expired = await sweepIdleAgentProcesses(deadline, {
      db: parker.db,
      agentId: s.id,
      isRuntimeConnected: () => true,
      dispatch: async () => {
        /* Observe admission before dispatch. */
      },
    });
    expect(expired.parkedAgentIds).toEqual([s.id]);
    await actor.db.transaction((tx) =>
      insertPendingAgentInput(
        tx,
        {
          id: ulid(),
          taskId: s.taskId,
          targetAgentId: s.id,
          payload: "relocated",
          kind: "review_notice",
        },
        { emit: { kind: "review_notice" } },
        { idleRestRelocation: true },
      ),
    );
    expect((await row(s.id)).stopReason).toBe("idle_ttl");
    expect((await row(s.id)).idleRestInputGraceUntil).toEqual(deadline);
  });

  it("exit receipt rollback leaves the input's single start owner intact", async () => {
    const s = await seed();
    const parked = await park(s);
    await runEffectSweep(parker.db, { effectIds: parked.effectIds });
    await deliver(s);
    // Input hands the in-flight rest off at once; the start does not wait on the exit.
    expect((await row(s.id)).pid).toBeNull();
    const owner = () =>
      effectRows(s).then((rows) => rows.filter((e) => e.effect_kind === "agent_spawn_request"));
    expect(await owner()).toHaveLength(1);
    await holder.query(`CREATE FUNCTION reject_idle_exit_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.signal_type = 'AgentExited' THEN RAISE EXCEPTION 'exit receipt rollback'; END IF; RETURN NEW; END $$;
      CREATE CONSTRAINT TRIGGER reject_idle_exit_receipt AFTER INSERT ON runtime_signal_receipts
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_idle_exit_receipt()`);
    try {
      await expect(signal(s, "exit")).rejects.toThrow();
      expect(await owner()).toHaveLength(1);
    } finally {
      await holder.query(
        "DROP TRIGGER reject_idle_exit_receipt ON runtime_signal_receipts; DROP FUNCTION reject_idle_exit_receipt()",
      );
    }
    await signal(s, "exit");
    expect(await owner()).toHaveLength(1);
    await finishResume(s, "durable assignment");
  });

  it.each([0, 10])(
    "Idle delivery is independent of publication with %i ms query latency",
    async (latencyMs) => {
      const s = await seed();
      await append(s.id, {
        type: "AgentLifecycleStateChanged",
        ...s.identity,
        state: "working",
        turnEpoch: 2,
      });
      await actor.db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: s.taskId,
        targetAgentId: s.id,
        kind: "review_notice",
        payload: "idle fallback input",
      });
      const pool = new Pool({ connectionString: env.url, max: 4 });
      const closePool = trackPostgresPoolClosure(pool);
      const trace = instrumentPostgresPool(pool, { latencyMs });
      const measuredDb = drizzle({ client: pool, relations: appRelations });
      setTestDb(measuredDb);
      const publication = barrier();
      let handling: Promise<void> | undefined;
      let released = false;
      let committedAt = 0;
      let receiptQueries = 0;
      let sentAt = 0;
      let heldAtSend = false;
      const publish = eventPublisher.publishInsertedTaskEventToUi;
      const spy = vi
        .spyOn(eventPublisher, "publishInsertedTaskEventToUi")
        .mockImplementation(async (...args) => {
          await publication.wait;
          return publish(...args);
        });
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, () => {
          wire(args[1]);
          if (args[1].type === "SendInput") {
            sentAt = performance.now();
            heldAtSend = !released;
          }
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      });
      try {
        const { handleRuntimeSignal } = await import("@/server/runtime/signals");
        trace.start();
        handling = handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentStateChanged",
            agentId: String(s.id),
            executionGeneration: 0,
            spawnIncarnationId: s.identity.spawnIncarnationId,
            turnEpoch: 2,
            state: { newState: "idle" },
          }),
          testSignalContext({
            runtimeId: s.runtimeId,
            connectionId: `test:${s.runtimeId}`,
            signalId: crypto.randomUUID(),
            sessionAuthority: sessionAuthority(s.runtimeId, `test:${s.runtimeId}`, 1),
            deferReceiptEffects: true,
            onReceiptCommitted: () => {
              committedAt = performance.now();
              receiptQueries = trace.queries.length;
            },
          }),
        ).then(async (receipt) => {
          await receipt.effects?.();
        });
        await expect.poll(() => commands("SendInput").length, { timeout: 10_000 }).toBe(1);
        expect(heldAtSend).toBe(true);
        released = true;
        publication.release();
        await handling;
        trace.stop();
        console.log(
          "IDLE_DELIVERY_TIMING",
          JSON.stringify({
            latencyMs,
            receiptQueries,
            totalQueries: trace.queries.length,
            receiptToWireMs: Math.round(sentAt - committedAt),
            heldAtSend,
          }),
        );
        expect(commands("SendInput")).toHaveLength(1);
        expect(heldAtSend).toBe(true);
        expect(receiptQueries).toBeLessThanOrEqual(35);
      } finally {
        released = true;
        publication.release();
        await runPostgresCleanup([
          async () => {
            await handling;
          },
          () => {
            spy.mockRestore();
            trace.stop();
            setTestDb(actor.db);
          },
          closePool,
        ]);
      }
    },
  );

  it("claim committed then park then send: the final fence refuses the retiring incarnation and unclaims for wake", async () => {
    const s = await seed();
    const claimed = barrier();
    const send = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "SendInput") {
        await args[5]?.();
        args[5] = undefined;
        claimed.release();
        await send.wait;
      }
      await runSendBoundary(args, () => {
        wire(args[1]);
      });
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    const input = deliver(s);
    try {
      await claimed.wait;
      expect((await inputRows(s))[0]?.dispatch_claimed_at).not.toBeNull();
      expect((await park(s)).parkedAgentIds).toEqual([s.id]);
    } finally {
      send.release();
    }
    expect(await input).toEqual({ outcome: "queued" });
    expect(commands("SendInput")).toEqual([]);
    expect(await inputRows(s)).toMatchObject([
      { payload: "durable assignment", dispatch_claimed_at: null, delivery_attempt_id: null },
    ]);
    await signal(s, "exit");
    await finishResume(s, "durable assignment");
  });

  it("a timeout extension committed before the stop send fence refuses and reschedules the pending stop", async () => {
    const s = await seed();
    const parked = await park(s);
    expect(parked.parkedAgentIds).toEqual([s.id]);
    const boundary = barrier();
    const proceed = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "StopAgent") {
        boundary.release();
        await proceed.wait;
      }
      await runSendBoundary(args, () => {
        wire(args[1]);
      });
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    const wake = () =>
      actor.db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, s.runtimeId));
    const [before] = await wake();
    const stopping = runEffectSweep(parker.db, { effectIds: parked.effectIds, now: s.now });
    const editLocked = barrier();
    const finishEdit = barrier();
    let editing: Promise<void> | undefined;
    try {
      await Promise.race([
        boundary.wait,
        stopping.then(() => {
          throw new Error("stop effect did not reach the send fence");
        }),
      ]);
      editing = actor.db.transaction(async (tx) => {
        await tx
          .update(runtimes)
          .set({ agentIdleTimeoutSeconds: 240 })
          .where(eq(runtimes.id, s.runtimeId));
        await requestIdleParkRescheduleInTx(tx, s.runtimeId);
        editLocked.release();
        await finishEdit.wait;
      });
      await Promise.race([editLocked.wait, editing]);
      proceed.release();
      expect(await env.waitUntilBlocked(parker)).toContain(actor.pid);
      expect(commands("StopAgent")).toEqual([]);
      finishEdit.release();
      await editing;
      const [edited] = await wake();
      expect(edited?.seq).toBeGreaterThan(before?.seq ?? 0);
      expect(edited?.dueAt).toBeInstanceOf(Date);
    } finally {
      finishEdit.release();
      proceed.release();
      await Promise.all([editing, stopping]);
    }

    expect(commands("StopAgent")).toEqual([]);
    expect(await row(s.id)).toMatchObject({ pid: 123, stopReason: null, intentionalStopAt: null });
    const [stop] = await actor.db
      .select()
      .from(taskEffects)
      .where(inArray(taskEffects.id, parked.effectIds));
    expect(stop).toMatchObject({ state: "dead", dispatchedAt: null });
    const deadline = new Date(s.idleSince.getTime() + 240_000);
    expect(await idleAgentProcessDeadline(actor.db, s.runtimeId, s.now)).toEqual(deadline);
    const reparked = await sweepIdleAgentProcesses(deadline, {
      db: parker.db,
      agentId: s.id,
      isRuntimeConnected: () => true,
      dispatch: () => Promise.resolve(),
    });
    expect(reparked.parkedAgentIds).toEqual([s.id]);
  });

  it.each(["working", "generation", "incarnation", "grace"] as const)(
    "%s commits while stop final dispatch is blocked: no stale StopAgent reaches the wire",
    async (replacement) => {
      const s = await seed();
      const parked = await park(s);
      const boundary = barrier();
      const proceed = barrier();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if (args[1].type === "StopAgent") {
          boundary.release();
          await proceed.wait;
        }
        await runSendBoundary(args, () => {
          wire(args[1]);
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      });
      const stopping = runEffectSweep(parker.db, { effectIds: parked.effectIds });
      await boundary.wait;
      const gate = await holdTask(s, async (tx) => {
        if (replacement === "working") {
          await appendTx(tx, s.id, {
            type: "AgentLifecycleStateChanged",
            ...s.identity,
            state: "working",
            turnEpoch: 2,
          });
        } else {
          await tx
            .update(agents)
            .set(
              replacement === "generation"
                ? { executionGeneration: 1 }
                : replacement === "grace"
                  ? {
                      idleRestInputGraceUntil: new Date(
                        Date.now() + DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS * 1_000,
                      ),
                    }
                  : { turnIncarnationId: crypto.randomUUID() },
            )
            .where(eq(agents.id, s.id));
        }
      });
      try {
        proceed.release();
        expect(await env.waitUntilBlocked(parker)).toContain(holder.pid);
        expect(commands("StopAgent")).toEqual([]);
      } finally {
        gate.release();
        proceed.release();
      }
      await gate.done;
      await stopping;
      expect(commands("StopAgent")).toEqual([]);
      expect((await effectRows(s))[0]?.state).toBe("dead");
      if (replacement === "working")
        expect(
          await env.readCommitted(
            "SELECT state,pid,stop_reason,intentional_stop_at FROM agents WHERE id=$1",
            [s.id],
          ),
        ).toMatchObject([
          { state: "working", pid: 123, stop_reason: null, intentional_stop_at: null },
        ]);
    },
  );

  it.each(["generation", "incarnation"] as const)(
    "stop dispatch commits before replacement %s: its exact old-owner exit cannot stop the replacement",
    async (replacement) => {
      const s = await seed();
      const parked = await park(s);
      const dispatched = barrier();
      const ack = barrier();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, () => {
          wire(args[1]);
        });
        if (args[1].type === "StopAgent") {
          dispatched.release();
          await ack.wait;
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      });
      const stopping = runEffectSweep(parker.db, { effectIds: parked.effectIds });
      const incarnation = crypto.randomUUID();
      try {
        await dispatched.wait;
        expect(
          await env.readCommitted(
            "SELECT dispatched_at IS NOT NULL AS dispatched FROM task_effects WHERE id=$1",
            [parked.effectIds[0] ?? "missing"],
          ),
        ).toEqual([{ dispatched: true }]);
        const gate = await holdTask(s, async (tx) => {
          await tx
            .update(agents)
            .set({
              ...(replacement === "generation"
                ? { executionGeneration: 1 }
                : { turnIncarnationId: incarnation }),
              state: "working",
              pid: 999,
              runtimeIdleSince: null,
              intentionalStopAt: null,
              stopReason: null,
            })
            .where(eq(agents.id, s.id));
        });
        gate.release();
        await gate.done;
        await env.assertNotBlocked(holder);
      } finally {
        ack.release();
      }
      await stopping;
      await signal(s, "exit");
      await runEffectSweep(parker.db, { effectIds: parked.effectIds });
      expect(commands("StopAgent")).toHaveLength(1);
      expect(commands("StopAgent")[0]).toMatchObject({
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: s.identity.spawnIncarnationId,
      });
      expect(
        await env.readCommitted(
          "SELECT state,pid,execution_generation,turn_incarnation_id,stop_reason FROM agents WHERE id=$1",
          [s.id],
        ),
      ).toEqual([
        {
          state: "working",
          pid: 999,
          execution_generation: replacement === "generation" ? 1 : 0,
          turn_incarnation_id:
            replacement === "incarnation" ? incarnation : s.identity.spawnIncarnationId,
          stop_reason: null,
        },
      ]);
      expect(commands("SpawnAgent")).toEqual([]);
    },
  );

  it.each(["exit_first", "park_first"] as const)(
    "settles the old ambiguous stop without affecting a new park, %s",
    async (order) => {
      const s = await seed();
      const oldPark = await park(s);
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
        await runSendBoundary(args, () => {
          wire(args[1]);
        });
        throw new CommandAckLostError({
          runtimeId: args[0],
          commandId: args[4] ?? "test",
          commandType: "StopAgent",
          dispatchedAt: new Date(),
          message: "lost stop ACK",
        });
      });
      await runEffectSweep(parker.db, { effectIds: oldPark.effectIds });
      const oldId = oldPark.effectIds[0];
      expect((await effectRows(s)).find((effect) => effect.id === oldId)?.state).toBe("ambiguous");

      const replacement = crypto.randomUUID();
      await actor.db
        .update(agents)
        .set({
          executionGeneration: 1,
          turnIncarnationId: replacement,
          runtimeObservedSpawnIncarnationId: replacement,
          pid: 999,
          intentionalStopAt: null,
          stopReason: null,
        })
        .where(eq(agents.id, s.id));
      const inputs = await inputRows(s);
      const gate = await holdTask(s);
      let exiting: ReturnType<typeof signal> | undefined;
      let parking: ReturnType<typeof park> | undefined;
      const startExit = async () => {
        exiting = signal(s, "exit", undefined, true);
        void Promise.allSettled([exiting]);
        expect(await env.waitUntilBlocked(actor, { operation: exiting })).not.toHaveLength(0);
      };
      const startPark = async () => {
        parking = park(s);
        void Promise.allSettled([parking]);
        expect(await env.waitUntilBlocked(parker, { operation: parking })).not.toHaveLength(0);
      };
      try {
        if (order === "exit_first") {
          await startExit();
          await startPark();
        } else {
          await startPark();
          await startExit();
        }
        await env.waitUntilBlockedBy([actor, parker], holder);
      } finally {
        gate.release();
        await Promise.allSettled([gate.done, exiting, parking]);
      }
      await exiting;
      const newPark = await parking;
      expect(newPark?.parkedAgentIds).toEqual([s.id]);
      expect(newPark?.effectIds).toHaveLength(1);
      expect(await row(s.id)).toMatchObject({
        executionGeneration: 1,
        turnIncarnationId: replacement,
        pid: 999,
        state: "idle",
        stopReason: "idle_ttl",
      });
      expect(await inputRows(s)).toEqual(inputs);
      expect((await effectRows(s)).find((effect) => effect.id === oldId)).toMatchObject({
        state: "succeeded",
        last_error: null,
      });
      await runEffectSweep(parker.db, { effectIds: newPark?.effectIds });
      expect(commands("StopAgent")).toHaveLength(2);
      expect(commands("StopAgent")[1]).toMatchObject({
        expectedExecutionGeneration: 1,
        expectedSpawnIncarnationId: replacement,
      });
      expect(commands("SpawnAgent")).toEqual([]);
    },
  );

  it("stop dispatched then Working consumes input then exit: one free resume nudge without replay", async () => {
    const s = await seed();
    await deliver(s, "already consumed assignment");
    const [pending] = await inputRows(s);
    if (!pending?.delivery_attempt_id) throw new Error("missing original claim");
    const parked = await park(s);
    await runEffectSweep(parker.db, { effectIds: parked.effectIds });
    expect(commands("StopAgent")).toHaveLength(1);
    await signal(s, "working", pending.delivery_attempt_id);
    expect(await inputRows(s)).toEqual([]);
    await signal(s, "exit");
    await runEffectSweep(actor.db, { kinds: ["db_repair", "agent_spawn_request"] });
    expect(await inputRows(s)).toMatchObject([{ payload: "continue" }]);
    await finishResume(s, "continue");
    expect(
      commands("SendInput").filter(
        (c) => c.type === "SendInput" && c.text === "already consumed assignment",
      ),
    ).toHaveLength(1);
  });

  it("returns queued during a held recovery spawn ACK, preserves adoption and frames inputs once FIFO", async () => {
    const s = await seed();
    const parked = await park(s);
    await runEffectSweep(parker.db, { effectIds: parked.effectIds });
    await signal(s, "exit");
    const reached = barrier();
    const release = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        wire(args[1]);
      });
      if (args[1].type === "SpawnAgent") {
        reached.release();
        await release.wait;
      }
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    const delivery = deliver(s);
    const settled = Promise.allSettled([delivery]);
    try {
      await reached.wait;
      await expect(
        Promise.race([
          delivery,
          new Promise((_, reject) => {
            const timer = setTimeout(() => {
              reject(new Error("delivery waited for SpawnAgent ACK"));
            }, 5_000);
            timer.unref();
          }),
        ]),
      ).resolves.toEqual({ outcome: "queued" });
      expect(commands("SendInput")).toHaveLength(0);
      expect(await inputRows(s)).toMatchObject([{ payload: "durable assignment" }]);
      expect(
        (await effectRows(s)).some(
          (effect) =>
            ["agent_spawn_request", "runtime_spawn"].includes(effect.effect_kind) &&
            ["pending", "leased", "ambiguous"].includes(effect.state),
        ),
      ).toBe(true);
      await expect(deliver(s, "second assignment")).resolves.toEqual({ outcome: "queued" });
      expect(commands("SendInput")).toHaveLength(0);
      const spawning = await row(s.id, parker.db);
      expect(spawning.pid).toBeNull();
      expect(spawning.turnIncarnationId).not.toBe(s.identity.spawnIncarnationId);
      const { armAgentSpawnRepairInTransaction } = await import("@/server/engine/spawn-repair");
      const adopted = await parker.db.transaction((tx) =>
        armAgentSpawnRepairInTransaction(tx, {
          taskId: s.taskId,
          agentId: s.id,
          executionGeneration: 0,
          restartBudget: "none",
        }),
      );
      expect(adopted).not.toBeNull();
      const current = await row(s.id, parker.db);
      expect(current.turnIncarnationId).toBe(spawning.turnIncarnationId);
      expect(current.runtimeSpawnTerminalIncarnationId).not.toBe(current.turnIncarnationId);
    } finally {
      release.release();
      await settled;
      await flushBackgroundWork();
    }
    await delivery;
    const accepted = await row(s.id);
    expect(accepted.runtimeSpawnAcceptedIncarnationId).toBe(accepted.turnIncarnationId);
    expect(accepted.runtimeSpawnTerminalIncarnationId).not.toBe(accepted.turnIncarnationId);
    expect(commands("SpawnAgent")).toHaveLength(1);
    // Both inputs wait for the committed AgentSpawned, then frame once in FIFO.
    expect(commands("SendInput")).toEqual([]);
    if (!accepted.turnIncarnationId) throw new Error("missing accepted incarnation");
    await spawned(s, accepted.turnIncarnationId);
    expect(
      commands("SendInput").map((command) => (command.type === "SendInput" ? command.text : "")),
    ).toEqual(["durable assignment", "second assignment"]);
  });

  it.each(["input_first", "exit_first"] as const)(
    "input versus ambiguous stop settlement, %s",
    async (order) => {
      const s = await seed();
      const parked = await park(s);
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, () => {
          wire(args[1]);
        });
        if (args[1].type === "StopAgent")
          throw new CommandAckLostError({
            runtimeId: args[0],
            commandId: args[4] ?? "test",
            commandType: "StopAgent",
            dispatchedAt: new Date(),
            message: "lost stop ACK",
          });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: "test",
          accepted: true,
        };
      });
      await runEffectSweep(parker.db, { effectIds: parked.effectIds });
      expect((await effectRows(s))[0]?.state).toBe("ambiguous");
      const gate = await holdTask(s);
      setTestDb(parker.db);
      let input: ReturnType<typeof deliver> | undefined;
      let exiting: ReturnType<typeof signal> | undefined;
      try {
        if (order === "input_first") {
          input = deliver(s);
          await env.waitUntilBlocked(actor);
          exiting = signal(s, "exit");
          await env.waitUntilBlocked(parker);
        } else {
          exiting = signal(s, "exit");
          await env.waitUntilBlocked(parker);
          input = deliver(s);
          await env.waitUntilBlocked(actor);
        }
        expect(commands("SpawnAgent")).toEqual([]);
        expect((await effectRows(s)).find((e) => e.effect_kind === "runtime_stop")?.state).toBe(
          "ambiguous",
        );
      } finally {
        gate.release();
      }
      await gate.done;
      try {
        expect((await input).outcome).toBe("queued");
        await exiting;
      } finally {
        setTestDb(actor.db);
      }
      await finishResume(s, "durable assignment");
      expect((await effectRows(s)).find((e) => e.effect_kind === "runtime_stop")?.state).toBe(
        "succeeded",
      );
      expect(commands("StopAgent")).toHaveLength(1);
    },
  );

  it.each(["dream_first", "park_first"] as const)(
    "dream claim versus TTL stop, %s",
    async (order) => {
      const s = await seed();
      const anchor = new Date();
      await actor.db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, s.taskId));
      const [task] = await actor.db.select().from(tasks).where(eq(tasks.id, s.taskId));
      if (!task) throw new Error("missing task");
      const deps = {
        ...defaultDormancyDeps,
        now: () => new Date(),
        isRuntimeConnected: () => true,
      };
      if (order === "dream_first") {
        expect(await initiateDormancyDream(actor.db, await row(s.id), task, anchor, deps)).toBe(
          true,
        );
        // The committed dream request already keeps the agent out of the park's candidate scan.
        expect((await park(s)).parkedAgentIds).toEqual([]);
        expect(
          (
            await env.readCommitted(
              "SELECT dreaming_requested_at,stop_reason FROM agents WHERE id=$1",
              [s.id],
            )
          )[0]?.dreaming_requested_at,
        ).not.toBeNull();
        expect(await effectRows(s)).toEqual([]);
        expect(commands("SendInput")).toHaveLength(0);
        const reserved = await actor.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, s.id));
        expect(reserved).toHaveLength(1);
        expect(reserved[0]).toMatchObject({
          kind: "memory_review",
          dispatchGuard: { kind: "dream" },
        });
        await dispatchPendingInputsForAgent(actor.db, s.id);
        expect(commands("SendInput")).toHaveLength(1);
      } else {
        const old = await row(s.id);
        expect((await park(s)).parkedAgentIds).toEqual([s.id]);
        const gate = await holdTask(s);
        const dreaming = initiateDormancyDream(actor.db, old, task, anchor, deps);
        try {
          await env.waitUntilBlocked(actor);
        } finally {
          gate.release();
        }
        await gate.done;
        const dreamed = await dreaming;
        expect(
          await env.readCommitted(
            "SELECT id FROM pending_agent_inputs WHERE target_agent_id=$1 AND kind='memory_review'",
            [s.id],
          ),
        ).toEqual([]);
        expect(dreamed).toBe(false);
        expect(commands("SendInput")).toHaveLength(0);
        expect(
          await env.readCommitted(
            "SELECT dreaming_requested_at,stop_reason FROM agents WHERE id=$1",
            [s.id],
          ),
        ).toMatchObject([{ dreaming_requested_at: null, stop_reason: "idle_ttl" }]);
      }
    },
  );

  it("the explicit sweep dispatches durable stops with bounded parallel sends", async () => {
    const s = await seed();
    // Fifty-one candidates exceed the ordinary scheduler's fifty-row batch.
    for (let index = 0; index < 50; index++) {
      const [extra] = await actor.db
        .insert(agents)
        .values({
          taskId: s.taskId,
          roleId: s.workerRoleId,
          wireName: `ttl-${String(index)}`,
          agentConfig: { type: "claude", model: "opus" },
          instanceIndex: index + 2,
          worktreePath: `/tmp/ttl-${String(index)}`,
          branchName: `ttl-${String(index)}`,
          state: "unknown",
        })
        .returning();
      if (!extra) throw new Error("missing extra agent");
      const identity = {
        ...s.identity,
        agentId: extra.id,
        spawnIncarnationId: crypto.randomUUID(),
      };
      await append(extra.id, {
        type: "AgentLifecycleCreated",
        agentId: extra.id,
        executionGeneration: 0,
      });
      await append(extra.id, { type: "AgentLifecycleSpawnRequested", ...identity });
      await append(extra.id, {
        type: "AgentLifecycleSpawned",
        ...identity,
        pid: 456 + index,
        turnEpoch: 1,
      });
      await append(extra.id, {
        type: "AgentLifecycleStateChanged",
        ...identity,
        state: "idle",
        turnEpoch: 1,
        runtimeObservedAt: s.idleSince.toISOString(),
      });
    }
    // This batch tests stop fan-out, not connection expiry. Retain runtime
    // presence across fixture construction and every round of the wire barrier.
    await actor.db
      .update(runtimes)
      .set({ connectionLeaseAt: new Date("2099-01-01T00:00:00Z") })
      .where(eq(runtimes.id, s.runtimeId));

    const ack = barrier();
    const bothSent = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        wire(args[1]);
      });
      if (commands("StopAgent").length === 8) bothSent.release();
      await ack.wait;
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    const parking = sweepIdleAgentProcesses(s.now, {
      db: parker.db,
      isRuntimeConnected: () => true,
    });
    try {
      await bothSent.wait;
      expect(commands("StopAgent")).toHaveLength(8);
      expect(
        await env.readCommitted(
          "SELECT count(*)::int AS count, bool_and(available_at = (payload->'idleRest'->>'requestedAt')::timestamptz) AS availability_matches_request FROM task_effects WHERE runtime_id=$1 AND effect_kind='runtime_stop'",
          [s.runtimeId],
        ),
      ).toEqual([{ count: 51, availability_matches_request: true }]);
    } finally {
      ack.release();
    }
    await parking;
    expect(commands("StopAgent")).toHaveLength(51);
  });

  it("mutation control: Working invalidates a committed unsent TTL stop at the wire boundary", async () => {
    const s = await seed();
    const parked = await park(s);
    await append(s.id, {
      type: "AgentLifecycleStateChanged",
      ...s.identity,
      state: "working",
      turnEpoch: 2,
    });
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      // Dedicated mutation run removes only the command's final stop fence.
      if (process.env.UNC_MUTATE_IDLE_STOP_FENCE === "1" && args[1].type === "StopAgent")
        args[6] = undefined;
      await runSendBoundary(args, () => {
        wire(args[1]);
      });
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId: "test", accepted: true };
    });
    await runEffectSweep(parker.db, { effectIds: parked.effectIds });
    expect(commands("StopAgent")).toEqual([]);
    expect(
      await env.readCommitted("SELECT state,pid,stop_reason FROM agents WHERE id=$1", [s.id]),
    ).toEqual([{ state: "working", pid: 123, stop_reason: null }]);
  });

  async function armWake(
    agentId: number,
    runtimeId: string,
    createdAt: Date,
    effectKind: "runtime_spawn" | "runtime_wake" = "runtime_wake",
  ) {
    const agent = await row(agentId);
    const id = ulid();
    await actor.db.insert(taskEffects).values({
      id,
      taskId: agent.taskId,
      originCycle: 1,
      effectKind,
      target: String(agentId),
      runtimeId,
      agentId: String(agentId),
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
      payload: { restartBudget: "none" },
      createdAt,
      availableAt: createdAt,
      demandAt: createdAt,
      demandOrderId: id,
    });
    return id;
  }
  async function admit(
    session: PostgresSession,
    agentId: number,
    runtimeId: string,
    capacity: AgentLiveCapacityPolicy = { kind: "unreserved" },
  ) {
    await session.db.transaction(async (tx) => {
      const runtime = await lockRuntimeCapacity(tx, runtimeId);
      if (!runtime) throw new Error("missing runtime");
      const [agent] = await tx.select().from(agents).where(eq(agents.id, agentId)).for("update");
      if (!agent) throw new Error("missing admission owner");
      await admitRuntimeLiveTransitions(tx, {
        runtime,
        capacity,
        candidates: [
          {
            agentId,
            taskId: agent.taskId,
            wireName: agent.wireName,
            executionGeneration: agent.executionGeneration,
            runtimeId: agent.runtimeId,
            state: agent.state,
            nextRuntimeId: runtimeId,
            nextState: "working",
          },
        ],
      });
      await tx
        .update(agents)
        .set({ runtimeId, state: "working", pid: 789 })
        .where(eq(agents.id, agentId));
      await tx
        .update(taskEffects)
        .set({ state: "succeeded" })
        .where(
          and(
            eq(taskEffects.agentId, String(agentId)),
            inArray(taskEffects.effectKind, ["runtime_spawn", "runtime_wake"]),
          ),
        );
    });
  }
  async function capacityTask(s: Seed) {
    const task = await scaffoldTask(actor.db, {
      withWorker: false,
      coordinatorState: "unknown",
      taskStatus: "created",
      accountId: s.accountId,
      userId: s.userId,
    });
    return task;
  }

  it.each(
    (
      [
        ["runtime_wake", "runtime_wake"],
        ["runtime_spawn", "runtime_spawn"],
        ["runtime_spawn", "runtime_wake"],
      ] as const
    ).flatMap(([olderKind, youngerKind]) =>
      (["older_first", "younger_first"] as const).map((order) => ({
        olderKind,
        youngerKind,
        order,
      })),
    ),
  )(
    "FIFO $olderKind/$youngerKind on a full runtime, contention=$order",
    async ({ order, olderKind, youngerKind }) => {
      const s = await seed();
      await actor.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, s.runtimeId));
      const older = await scaffoldTask(actor.db, {
        withWorker: false,
        coordinatorState: "unknown",
      });
      const younger = await scaffoldTask(actor.db, {
        withWorker: false,
        coordinatorState: "unknown",
      });
      for (const task of [older, younger])
        await actor.db
          .update(agents)
          .set({
            runtimeId: s.runtimeId,
            turnIncarnationId: crypto.randomUUID(),
            stopReason: "idle_ttl",
          })
          .where(eq(agents.id, task.coordinator.id));
      const olderId = await armWake(older.coordinator.id, s.runtimeId, s.now, olderKind);
      const youngerId = await armWake(younger.coordinator.id, s.runtimeId, s.now, youngerKind);
      // PostgreSQL retains the sub-millisecond ordering lost by a JS Date.
      await actor.query(
        "UPDATE task_effects SET demand_at=TIMESTAMPTZ '2026-10-05 01:00:00.000001Z', created_at=TIMESTAMPTZ '2026-10-06 01:00:00Z' WHERE id=$1",
        [olderId],
      );
      await actor.query(
        "UPDATE task_effects SET demand_at=TIMESTAMPTZ '2026-10-05 01:00:00.000002Z', created_at=TIMESTAMPTZ '2026-10-05 01:00:00Z' WHERE id=$1",
        [youngerId],
      );
      await expect(admit(actor, older.coordinator.id, s.runtimeId)).rejects.toBeInstanceOf(
        RuntimeCapacityExhaustedError,
      );
      await expect(admit(actor, younger.coordinator.id, s.runtimeId)).rejects.toBeInstanceOf(
        RuntimeCapacityExhaustedError,
      );
      const held = barrier();
      const release = barrier();
      const freeing = holder.db.transaction(async (tx) => {
        await lockRuntimeCapacity(tx, s.runtimeId);
        await tx
          .update(agents)
          .set({ state: "unknown", pid: null, stopReason: "idle_ttl", runtimeIdleSince: null })
          .where(eq(agents.id, s.id));
        held.release();
        await release.wait;
      });
      await held.wait;
      const firstId = order === "older_first" ? older.coordinator.id : younger.coordinator.id;
      const secondId = order === "older_first" ? younger.coordinator.id : older.coordinator.id;
      // Capture both outcomes before releasing the lock so a rejected waiter cannot leak.
      const first = admit(actor, firstId, s.runtimeId).then(
        () => "admitted",
        (error: Error) => error,
      );
      let second: Promise<string | Error> | undefined;
      try {
        await env.waitUntilBlocked(actor);
        second = admit(parker, secondId, s.runtimeId).then(
          () => "admitted",
          (error: Error) => error,
        );
        await env.waitUntilBlocked(parker);
        expect(
          await env.readCommitted("SELECT state FROM agents WHERE id=$1", [s.id]),
        ).toMatchObject([{ state: "idle" }]);
      } finally {
        release.release();
      }
      await freeing;
      const outcomes = [await first, await second];
      expect(outcomes[order === "older_first" ? 0 : 1]).toBe("admitted");
      expect(outcomes[order === "older_first" ? 1 : 0]).toBeInstanceOf(
        RuntimeCapacityExhaustedError,
      );
      expect(
        await env.readCommitted("SELECT state FROM agents WHERE id=$1", [older.coordinator.id]),
      ).toMatchObject([{ state: "working" }]);
      expect(
        await env.readCommitted("SELECT state FROM agents WHERE id=$1", [younger.coordinator.id]),
      ).toMatchObject([{ state: "unknown" }]);
      await actor.db
        .update(agents)
        .set({ state: "unknown", pid: null })
        .where(eq(agents.id, older.coordinator.id));
      await admit(parker, younger.coordinator.id, s.runtimeId);
      expect(
        await env.readCommitted("SELECT state FROM agents WHERE id=$1", [younger.coordinator.id]),
      ).toMatchObject([{ state: "working" }]);
    },
  );

  async function waitingCoordinator(s: Seed) {
    const task = await scaffoldTask(actor.db, {
      freezeGitExecution: true,
      withWorker: false,
      coordinatorState: "unknown",
      accountId: s.accountId,
      userId: s.userId,
      withRuntime: { coordinatorRuntimeId: s.runtimeId },
    });
    await actor.db.update(tasks).set({ runtimeId: s.runtimeId }).where(eq(tasks.id, task.taskId));
    await actor.db
      .update(agents)
      .set({ turnIncarnationId: crypto.randomUUID() })
      .where(eq(agents.id, task.coordinator.id));
    return task;
  }

  it("retirement commits while an armed spawn waits for owner locks: no start reaches the wire", async () => {
    const s = await seed();
    const target = await waitingCoordinator(s);
    const request = await actor.db.transaction((tx) =>
      armAgentSpawnRepairInTransaction(tx, {
        taskId: target.taskId,
        agentId: target.coordinator.id,
        executionGeneration: 0,
        restartBudget: "none",
        purpose: "runtime_reconnect",
      }),
    );
    if (!request) throw new Error("retirement race request missing");
    expect(
      await runEffectSweep(actor.db, {
        effectIds: [request.effectId],
        kinds: ["agent_spawn_request"],
      }),
    ).toMatchObject({ completed: 1, failed: 0 });
    const [child] = await actor.db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, target.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
      );
    if (!child) throw new Error("retirement race child missing");
    expect(child).toMatchObject({
      state: "pending",
      dispatchedAt: null,
      agentId: String(target.coordinator.id),
    });
    const original = await row(target.coordinator.id);
    expect(original).toMatchObject({
      runtimeId: child.runtimeId,
      executionGeneration: child.executionGeneration,
      turnIncarnationId: child.spawnIncarnationId,
    });
    const beforeIds = (
      await actor.db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(eq(taskEffects.taskId, target.taskId))
    )
      .map((effect) => effect.id)
      .sort();
    const held = barrier();
    const release = barrier();
    const transaction = holder.db.transaction.bind(holder.db);
    let heldOnce = false;
    const gate = vi.spyOn(holder.db, "transaction").mockImplementation((run, config) =>
      transaction(async (tx) => {
        const result = await run(tx);
        if (!heldOnce) {
          const [retired] = await tx
            .select()
            .from(agents)
            .where(eq(agents.id, target.coordinator.id));
          if (retired?.stopReason === "retired") {
            expect(retired).toMatchObject({
              runtimeId: original.runtimeId,
              executionGeneration: original.executionGeneration,
              turnIncarnationId: original.turnIncarnationId,
              pid: null,
            });
            expect(retired.intentionalStopAt).toBeInstanceOf(Date);
            heldOnce = true;
            held.release();
            await release.wait;
          }
        }
        return result;
      }, config),
    );
    const retiring = retireAgent(holder.db, original, {
      reason: "coordinator retires the armed owner",
      source: "user",
    });
    const retirement = Promise.allSettled([retiring]);
    let launching: ReturnType<typeof dispatchRuntimeSpawnEffectById> | undefined;
    try {
      await Promise.race([
        held.wait,
        retiring.then(() => {
          throw new Error("retire finished before its precommit barrier");
        }),
      ]);
      // Independent committed reads do not see the held retired write.
      expect((await row(target.coordinator.id, parker.db)).stopReason).not.toBe("retired");
      launching = dispatchRuntimeSpawnEffectById(actor.db, child.id);
      const launch = Promise.allSettled([launching]);
      expect(await env.waitUntilBlocked(actor, { operation: launching })).toContain(holder.pid);
      expect(
        commands("SpawnAgent").filter(
          (command) =>
            command.type === "SpawnAgent" && command.agentId === String(target.coordinator.id),
        ),
      ).toEqual([]);
      release.release();
      expect((await retirement)[0].status).toBe("fulfilled");
      expect((await launch)[0]).toMatchObject({ status: "fulfilled", value: "settled" });
      expect(heldOnce).toBe(true);
      const after = await row(target.coordinator.id);
      expect(after).toMatchObject({
        stopReason: "retired",
        pid: null,
        executionGeneration: original.executionGeneration,
        turnIncarnationId: original.turnIncarnationId,
      });
      expect(after.intentionalStopAt).toBeInstanceOf(Date);
      const effects = await actor.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.taskId, target.taskId));
      expect(effects.find((effect) => effect.id === child.id)).toMatchObject({
        state: "dead",
        lastError: "RuntimeSpawnOwnerRetiredError",
      });
      expect(effects.map((effect) => effect.id).sort()).toEqual(beforeIds);
      expect(
        commands("SpawnAgent").filter(
          (command) =>
            command.type === "SpawnAgent" && command.agentId === String(target.coordinator.id),
        ),
      ).toEqual([]);
    } finally {
      release.release();
      await Promise.allSettled([retiring, ...(launching ? [launching] : [])]);
      gate.mockRestore();
    }
  });

  async function contend(
    s: Seed,
    olderId: number,
    youngerId: number,
    order: "older_first" | "younger_first",
  ) {
    const held = barrier(),
      release = barrier();
    const freeing = holder.db.transaction(async (tx) => {
      await lockRuntimeCapacity(tx, s.runtimeId);
      await tx.update(agents).set({ state: "unknown", pid: null }).where(eq(agents.id, s.id));
      held.release();
      await release.wait;
    });
    await held.wait;
    const firstId = order === "older_first" ? olderId : youngerId;
    const secondId = order === "older_first" ? youngerId : olderId;
    const outcome = (session: PostgresSession, id: number) =>
      admit(session, id, s.runtimeId).then(
        () => "admitted" as const,
        (error: Error) => error,
      );
    const first = outcome(actor, firstId);
    let second: Promise<string | Error> | undefined;
    try {
      await env.waitUntilBlocked(actor, { operation: first });
      second = outcome(parker, secondId);
      await env.waitUntilBlocked(parker, { operation: second });
    } finally {
      release.release();
      await Promise.allSettled([freeing, first, second]);
    }
    const outcomes = [await first, await second];
    return {
      older: outcomes[order === "older_first" ? 0 : 1],
      younger: outcomes[order === "older_first" ? 1 : 0],
    };
  }

  it.each(["older_first", "younger_first"] as const)(
    "retains an older request's FIFO identity when conversion follows the younger spawn, contention=%s",
    async (order) => {
      const s = await seed();
      await actor.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, s.runtimeId));
      const older = await waitingCoordinator(s),
        younger = await waitingCoordinator(s);
      const request = await actor.db.transaction((tx) =>
        armAgentSpawnRepairInTransaction(tx, {
          taskId: older.taskId,
          agentId: older.coordinator.id,
          executionGeneration: 0,
          restartBudget: "none",
          purpose: "runtime_reconnect",
        }),
      );
      if (!request) throw new Error("older request missing");
      const demandAt = new Date(s.now.getTime() - 2000);
      await actor.db
        .update(taskEffects)
        .set({ demandAt, demandOrderId: request.effectId, availableAt: demandAt })
        .where(eq(taskEffects.id, request.effectId));
      const youngerEffect = await armWake(
        younger.coordinator.id,
        s.runtimeId,
        s.now,
        "runtime_spawn",
      );
      expect(
        await runEffectSweep(actor.db, {
          effectIds: [request.effectId],
          kinds: ["agent_spawn_request"],
        }),
      ).toMatchObject({ completed: 1, failed: 0 });
      const [child] = await actor.db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, older.taskId), eq(taskEffects.effectKind, "runtime_spawn")),
        );
      if (!child) throw new Error("converted start missing");
      expect(child).toMatchObject({
        demandAt,
        demandOrderId: request.effectId,
        dispatchedAt: null,
      });
      expect(
        await env.readCommitted<{ later: boolean }>(
          "SELECT c.created_at > y.created_at AS later FROM task_effects c, task_effects y WHERE c.id=$1 AND y.id=$2",
          [child.id, youngerEffect],
        ),
      ).toEqual([{ later: true }]);
      const result = await contend(s, older.coordinator.id, younger.coordinator.id, order);
      expect(result.older).toBe("admitted");
      expect(result.younger).toBeInstanceOf(RuntimeCapacityExhaustedError);
    },
  );

  it.each(
    (["dormant", "closed", "stale_generation", "future_retry"] as const).flatMap((gate) =>
      (["older_first", "younger_first"] as const).map((order) => ({ gate, order })),
    ),
  )(
    "an ineligible older start does not head-of-line block: $gate, contention=$order",
    async ({ gate, order }) => {
      const s = await seed();
      await actor.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, s.runtimeId));
      const older = await waitingCoordinator(s),
        younger = await waitingCoordinator(s);
      const olderEffect = await armWake(
        older.coordinator.id,
        s.runtimeId,
        new Date(s.now.getTime() - 2000),
        "runtime_spawn",
      );
      const youngerEffect = await armWake(
        younger.coordinator.id,
        s.runtimeId,
        s.now,
        "runtime_spawn",
      );
      const eligibleOlder = async () =>
        (
          await actor.db.execute<{ count: number }>(
            sql`SELECT count(*)::int AS count FROM (${eligibleRuntimeStartDemandSql({ runtimeId: s.runtimeId, now: s.now })}) demand WHERE demand."agentId"=${older.coordinator.id}`,
          )
        ).rows[0]?.count;
      expect(await eligibleOlder()).toBe(1);
      if (gate === "dormant")
        await actor.db
          .update(taskStates)
          .set({ phase: "assess", assessMode: "dormant" })
          .where(eq(taskStates.taskId, older.taskId));
      if (gate === "closed")
        await actor.db
          .update(taskStates)
          .set({ phase: "closed", outcome: "success", closureCause: "user", finishedAt: s.now })
          .where(eq(taskStates.taskId, older.taskId));
      if (gate === "stale_generation")
        await actor.db
          .update(taskEffects)
          .set({ executionGeneration: 99 })
          .where(eq(taskEffects.id, olderEffect));
      if (gate === "future_retry")
        await actor.db
          .update(taskEffects)
          .set({ retryNotBefore: new Date(s.now.getTime() + 3600000), capacityWaitingSince: s.now })
          .where(eq(taskEffects.id, olderEffect));
      expect(await eligibleOlder()).toBe(0);
      // The holder owns the runtime row, while both independent readers inspect the
      // younger candidate. The gated demand must not reserve a predecessor slot.
      const held = barrier(),
        release = barrier();
      const freeing = holder.db.transaction(async (tx) => {
        await lockRuntimeCapacity(tx, s.runtimeId);
        await tx.update(agents).set({ state: "unknown", pid: null }).where(eq(agents.id, s.id));
        held.release();
        await release.wait;
      });
      await held.wait;
      const readers: [PostgresSession, PostgresSession] =
        order === "older_first" ? [actor, parker] : [parker, actor];
      const probe = async (session: PostgresSession) =>
        session.db.transaction(async (tx) => {
          const runtime = await lockRuntimeCapacity(tx, s.runtimeId);
          if (!runtime) throw new Error("runtime missing");
          return admitRuntimeSlots(tx, {
            runtime,
            candidate: { demandAt: s.now, demandOrderId: youngerEffect },
            requiredSlots: 1,
          });
        });
      const first = probe(readers[0]);
      const tracked = Promise.allSettled([first]);
      let second: Promise<boolean> | undefined;
      try {
        await env.waitUntilBlocked(readers[0], { operation: first });
        second = probe(readers[1]);
        await env.waitUntilBlocked(readers[1], { operation: second });
      } finally {
        release.release();
        await Promise.allSettled([freeing, tracked, second]);
      }
      expect(await first).toBe(true);
      expect(await second).toBe(true);
      expect(await row(older.coordinator.id)).toMatchObject({ pid: null, state: "unknown" });
    },
  );

  it("rest releases a cross-task running validation reservation; another task starts and the validator wake waits with its pass intact", async () => {
    const s = await seed();
    await actor.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, s.runtimeId));
    await actor.db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.workerRoleId));
    const child = await scaffoldTask(actor.db, {
      withWorker: false,
      accountId: s.accountId,
      userId: s.userId,
    });
    await updateTaskPolicy(actor.db, child.taskId, { goalTaskId: s.taskId });
    const pass = ulid();
    await actor.db.insert(validations).values({
      id: pass,
      projectId: child.projectId,
      taskId: child.taskId,
      number: 1,
      kind: "result",
      status: "running",
      requesterKind: "goalie",
      requesterTaskId: s.taskId,
      validatorAgentId: s.id,
      validatorExecutionGeneration: 0,
      reservedRuntimeId: s.runtimeId,
    });
    const queued = await capacityTask(s);
    await expect(admit(parker, queued.coordinator.id, s.runtimeId)).rejects.toBeInstanceOf(
      RuntimeCapacityExhaustedError,
    );
    const parked = await park(s);
    await runEffectSweep(parker.db, { effectIds: parked.effectIds });
    await signal(s, "exit");
    expect(
      await env.readCommitted(
        "SELECT status,reserved_runtime_id,validator_agent_id FROM validations WHERE id=$1",
        [pass],
      ),
    ).toEqual([{ status: "running", reserved_runtime_id: s.runtimeId, validator_agent_id: s.id }]);
    await admit(parker, queued.coordinator.id, s.runtimeId);
    expect(
      await env.readCommitted("SELECT state,runtime_id FROM agents WHERE id=$1", [
        queued.coordinator.id,
      ]),
    ).toEqual([{ state: "working", runtime_id: s.runtimeId }]);
    await armWake(s.id, s.runtimeId, new Date());
    await expect(admit(actor, s.id, s.runtimeId)).rejects.toBeInstanceOf(
      RuntimeCapacityExhaustedError,
    );
    expect(
      await env.readCommitted("SELECT status,reserved_runtime_id FROM validations WHERE id=$1", [
        pass,
      ]),
    ).toEqual([{ status: "running", reserved_runtime_id: s.runtimeId }]);
    await actor.db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, queued.coordinator.id));
    await admit(actor, s.id, s.runtimeId);
    expect(
      await env.readCommitted("SELECT status,reserved_runtime_id FROM validations WHERE id=$1", [
        pass,
      ]),
    ).toEqual([{ status: "running", reserved_runtime_id: s.runtimeId }]);
  });
});
