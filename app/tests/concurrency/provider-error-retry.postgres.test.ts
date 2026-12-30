import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
/**
 * The provider-error retry loop under two real Postgres backends.
 *
 * Everything here is a claim PGlite structurally cannot make. PGlite is one
 * WASM backend behind one connection wrapped in an exclusive mutex, so
 * `FOR UPDATE` never blocks, `SKIP LOCKED` never skips, and any interleaving a
 * test observes there was imposed by JavaScript. Delete a lock from the
 * production code and the PGlite version still passes.
 *
 * Five claims, each with a specific regression behind it:
 *
 *   1. two scheduler ticks selecting the same parked agent send ONE `continue`;
 *   2. the restart budget survives a concurrent counter write — the signal's
 *      CAS re-reads and refuses rather than arming a fourth attempt;
 *   3. a `working` signal landing between selection and lock cancels the
 *      resume;
 *   4. the retry pass and `resumeInterruptedAgents` are disjoint by state, and
 *      neither blocks the other;
 *   5. a provider-error signal and an ordinary task-first kernel writer share
 *      one lock order. This is the only one whose regression is a DEADLOCK
 *      rather than a lost update, which is also why the racer has to be a
 *      task-first writer: two counter updaters racing each other take the same
 *      locks in the same order and could never expose a reversal.
 *
 * `setTestDb` pins `handleRuntimeSignal` to one session, so a signal always
 * runs on `signaller` and its racer always runs on `contender`.
 */
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { agents, runtimes, projects, taskEffects, taskStates } from "@/server/db/schema";
import { setTestDb } from "@/server/db/client";
import { PROVIDER_RETRY_MAX_ATTEMPTS } from "@/lib/agent-error-policy";
import { pauseTaskExecution } from "@/server/engine/task-pause";
import { autoResumeCandidatesQuery, resumeInterruptedAgents } from "@/server/engine/lifecycle";
import { resumeRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import {
  registerStubRuntimeSocket,
  markRuntimeReady,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { readSchedulerRetryResumeCandidates } from "@/server/scheduler/tick";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
  identifiedRuntimeSignal,
  testSignalContext,
  testSignalId,
} from "../helpers/runtime-signal";
import {
  barrier,
  gateBeforeCommit,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, {
    runtimeHasCapability: vi.fn(() => true),
  });
});

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { sendRuntimeCommand } from "@/server/runtime/commands";

const MINUTE_MS = 60_000;

/** The `serverOverloaded` frame from the 554 event log. */
const OVERLOADED = {
  newState: "errored",
  errorType: "overloaded",
  providerCode: "serverOverloaded",
  errorMessage: "Selected model is at capacity.",
} as const;

interface Fixture {
  s: ScaffoldResult;
  runtimeId: string;
  agentId: number;
  authority: SessionAuthority;
}

describePostgres("the provider-error retry loop under real contention", () => {
  let env: PostgresTestEnv;
  let signaller: PostgresSession;
  let contender: PostgresSession;
  let racer: PostgresSession;
  let nextSignal = 1;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "provider_retry", schema: { kind: "app" } });
    signaller = await env.session("runtime signal writer");
    contender = await env.session("second scheduler tick");
    racer = await env.session("task-first kernel writer");
    setTestDb(signaller.db);
  }, 120_000);

  afterAll(async () => {
    setTestDb(null);
    resetRuntimeConnectionsForTests();
    await env.destroy();
  });

  afterEach(() => {
    vi.mocked(sendRuntimeCommand).mockClear();
  });

  async function fixture(): Promise<Fixture> {
    const suffix = crypto.randomUUID().slice(0, 8);
    const s = await scaffoldTask(signaller.db, {
      freezeGitExecution: true,
      withWorker: false,
      taskStatus: "running",
      taskSlug: `retry-${suffix}`,
    });
    const runtimeId = `runtime-${crypto.randomUUID()}`;
    await signaller.db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      lastUsageProbeAt: new Date(),
      availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
    });
    await setRuntimeStateStream(signaller.db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
    await seedRuntimeAuthorityGates(signaller.db);
    // A registered stub socket, so the REAL `authorityForRuntime` resolves for
    // both writers. A synthesized authority that the runtime row does not agree
    // with is refused as `authority_moved` before it ever reaches a lock, and
    // the race would be between two no-ops.
    const authority = registerStubRuntimeSocket(runtimeId);
    markRuntimeReady(runtimeId, authority.connectionId, authority.activeConnectionSeq);
    await signaller.db
      .update(runtimes)
      .set({
        connectionLeaseAt: new Date(),
        activeConnectionId: authority.connectionId,
        activeConnectionSeq: authority.activeConnectionSeq,
      })
      .where(eq(runtimes.id, runtimeId));
    await signaller.db
      .update(agents)
      .set({
        runtimeId,
        state: "working",
        // A live process the provider is refusing, which is the shape the whole
        // marker exists for.
        pid: 4242,
        turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        lastSpawnAt: new Date(Date.now() - 60 * MINUTE_MS),
        sessionId: `sess-${suffix}`,
      })
      .where(eq(agents.id, s.coordinator.id));
    await seedAgentLifecycleProjection(signaller.db, s.coordinator.id);
    return { s, runtimeId, agentId: s.coordinator.id, authority };
  }

  async function signal(f: Fixture, state: Record<string, string | number>): Promise<void> {
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: String(f.agentId),
        state,
      }),
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.authority.connectionId,
        sessionAuthority: f.authority,
        signalId: testSignalId(nextSignal++),
        acceptHandshake: () => {
          throw new Error("acceptHandshake should not be called for AgentStateChanged");
        },
      }),
    );
  }

  /** Wind the armed marker past due, so the resume pass will take the row. */
  async function markerCameDue(f: Fixture): Promise<void> {
    await signaller.db
      .update(agents)
      .set({ retryNotBefore: new Date(Date.now() - MINUTE_MS) })
      .where(eq(agents.id, f.agentId));
  }

  function inputCommands(agentId: number) {
    return vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(
        ([, command]) =>
          (command as { type?: string; agentId?: string }).type === "SendInput" &&
          (command as { agentId?: string }).agentId === String(agentId),
      );
  }

  function stopCommands(agentId: number) {
    return vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(
        ([, command]) =>
          (command as { type?: string; agentId?: string }).type === "StopAgent" &&
          (command as { agentId?: string }).agentId === String(agentId),
      );
  }

  function spawnCommands(agentId: number) {
    return vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(
        ([, command]) =>
          (command as { type?: string; agentId?: string }).type === "SpawnAgent" &&
          (command as { agentId?: string }).agentId === String(agentId),
      );
  }

  async function committedAgent(agentId: number) {
    const [row] = await env.readCommitted<{
      state: string;
      restart_attempts: number;
      retry_not_before: Date | null;
      retry_reason: string | null;
      execution_generation: number;
      turn_incarnation_id: string | null;
    }>(
      "SELECT state, restart_attempts, retry_not_before, retry_reason, execution_generation, turn_incarnation_id FROM agents WHERE id = $1",
      [agentId],
    );
    if (!row) throw new Error("agent row missing");
    return row;
  }

  it("two ticks stop once, then replace once after exact exit", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);

    // Both ticks read the same candidate: this is the state the race starts in,
    // not an artefact of the test.
    const seenByBoth = await Promise.all([
      readSchedulerRetryResumeCandidates(signaller.db, {
        after: null,
        runtimeId: f.runtimeId,
        now: new Date(),
      }),
      readSchedulerRetryResumeCandidates(contender.db, {
        after: null,
        runtimeId: f.runtimeId,
        now: new Date(),
      }),
    ]);
    for (const rows of seenByBoth) {
      expect(rows.map((row) => row.agentId)).toContain(f.agentId);
    }

    await resumeRetryParkedAgent(signaller.db, {
      agentId: f.agentId,
      testHooks: {
        // The second tick runs to completion between the first tick's selection
        // and its locked recheck. Under a weakened CAS both would dispatch, and
        // the agent would receive `continue` twice for one failure.
        afterSelection: async () => {
          await resumeRetryParkedAgent(contender.db, { agentId: f.agentId });
        },
      },
    });

    expect(stopCommands(f.agentId)).toHaveLength(1);
    expect(inputCommands(f.agentId)).toHaveLength(0);
    expect(spawnCommands(f.agentId)).toHaveLength(0);

    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(f.agentId),
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      }),
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.authority.connectionId,
        sessionAuthority: f.authority,
        signalId: testSignalId(nextSignal++),
      }),
    );
    vi.mocked(sendRuntimeCommand).mockClear();
    await Promise.all([
      resumeRetryParkedAgent(signaller.db, { agentId: f.agentId }),
      resumeRetryParkedAgent(contender.db, { agentId: f.agentId }),
    ]);

    expect(spawnCommands(f.agentId)).toHaveLength(1);
    expect(inputCommands(f.agentId)).toHaveLength(1);
    const row = await committedAgent(f.agentId);
    expect(row.state).toBe("unknown");
    expect(row.retry_not_before).toBeNull();
    expect(row.execution_generation).toBe(1);
    expect(row.turn_incarnation_id).not.toBe(TEST_SPAWN_INCARNATION_ID);
    expect(spawnCommands(f.agentId)[0]?.[1]).toMatchObject({
      executionGeneration: 1,
      spawnIncarnationId: row.turn_incarnation_id,
    });
    expect(inputCommands(f.agentId)[0]?.[1]).toMatchObject({
      expectedExecutionGeneration: 1,
      expectedSpawnIncarnationId: row.turn_incarnation_id,
    });
    const [lifecycleOwner] = await env.readCommitted<{
      event_type: string;
      payload: {
        type: string;
        agentId: number;
        runtimeId: string;
        executionGeneration: number;
        spawnIncarnationId: string;
      };
    }>(
      `SELECT event_type, payload FROM events
        WHERE id = (SELECT last_lifecycle_event_id FROM agents WHERE id = $1)`,
      [f.agentId],
    );
    expect(lifecycleOwner).toEqual({
      event_type: "AgentLifecycleSpawnRequested",
      payload: {
        type: "AgentLifecycleSpawnRequested",
        agentId: f.agentId,
        runtimeId: f.runtimeId,
        executionGeneration: 1,
        spawnIncarnationId: row.turn_incarnation_id,
      },
    });

    const [effects] = await env.readCommitted<{ count: number }>(
      "SELECT count(*)::integer AS count FROM task_effects WHERE task_id = $1 AND effect_kind = 'runtime_input'",
      [f.s.taskId],
    );
    expect(effects?.count).toBe(1);
  });

  it("never charges past the provider cap when a competing writer takes the last of the budget", async () => {
    const f = await fixture();
    // One provider retry left.
    await signaller.db
      .update(agents)
      .set({ restartAttempts: PROVIDER_RETRY_MAX_ATTEMPTS - 1 })
      .where(eq(agents.id, f.agentId));

    // The competing writer takes the last slot and holds its transaction open.
    await contender.query("BEGIN");
    await contender.query("UPDATE agents SET restart_attempts = $2 WHERE id = $1", [
      f.agentId,
      PROVIDER_RETRY_MAX_ATTEMPTS,
    ]);

    const delivered = signal(f, OVERLOADED);
    // The signal must WAIT on the uncommitted row rather than read around it.
    // On PGlite there is no second session, so this can never be observed and
    // the whole claim would be vacuous.
    expect(await env.waitUntilBlocked(signaller)).toContain(contender.pid);
    expect(await settleState(delivered)).toBe("pending");

    await contender.query("COMMIT");
    await delivered;

    const row = await committedAgent(f.agentId);
    // The arming decision re-read the row after the CAS lost, saw the budget
    // spent, and armed nothing. A decision cached from before the wait would
    // have written one attempt past the provider cap with an armed marker.
    expect(row.restart_attempts).toBe(PROVIDER_RETRY_MAX_ATTEMPTS);
    expect(row.state).toBe("errored");
    expect(row.retry_not_before).toBeNull();
    expect(row.retry_reason).toBeNull();
  });

  it("cancels the resume when a working signal clears the marker mid-selection", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);
    vi.mocked(sendRuntimeCommand).mockClear();

    await resumeRetryParkedAgent(contender.db, {
      agentId: f.agentId,
      testHooks: {
        // The agent recovered on its own — a `working` frame arrives from the
        // runtime while the tick holds a stale selection snapshot.
        afterSelection: async () => {
          await signal(f, { newState: "working" });
        },
      },
    });

    // Nothing sent: re-prompting an agent that is already mid-turn injects a
    // stray `continue` into live work.
    expect(inputCommands(f.agentId)).toHaveLength(0);
    const row = await committedAgent(f.agentId);
    expect(row.state).toBe("working");
    expect(row.retry_not_before).toBeNull();
    const [effects] = await env.readCommitted<{ count: number }>(
      "SELECT count(*)::integer AS count FROM task_effects WHERE task_id = $1 AND effect_kind = 'runtime_input'",
      [f.s.taskId],
    );
    expect(effects?.count).toBe(0);
  });

  it("keeps the retry pass and reconnect auto-resume disjoint, and neither blocks the other", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);
    vi.mocked(sendRuntimeCommand).mockClear();

    // Hold the agent row from a third backend. The recovery step says the two
    // passes are disjoint by state — this one selects `unknown`, the retry pass
    // selects `errored` — and that claim has no evidence anywhere. If it were
    // wrong, reconnect auto-resume would reach `tryAutoRespawn` for this row and
    // BLOCK here, which is the only place the difference is visible: on PGlite
    // there is no second session for the lock to be held by.
    await racer.query("BEGIN");
    await racer.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [f.agentId]);

    // The SQL disjointness, asserted where it lives. Without this the case
    // could go green on any of the downstream guards (`isAutoResumeEligible`,
    // `tryAutoRespawn`'s live-pid refusal) rather than on the state predicate
    // the recovery step actually claims.
    const candidates = await autoResumeCandidatesQuery(contender.db, {
      runtimeId: f.runtimeId,
      now: new Date(),
      limit: 10,
    });
    expect(candidates.map((candidate) => candidate.agent.id)).not.toContain(f.agentId);

    await resumeInterruptedAgents(contender.db, { runtimeId: f.runtimeId });
    await env.assertNotBlocked(contender);
    expect(spawnCommands(f.agentId)).toHaveLength(0);

    await racer.query("COMMIT");

    // The retry pass owns this row and requests one exact stop. It cannot wake
    // or prompt until the old incarnation reports its exit.
    await resumeRetryParkedAgent(signaller.db, { agentId: f.agentId });
    expect(stopCommands(f.agentId)).toHaveLength(1);
    expect(inputCommands(f.agentId)).toHaveLength(0);
    expect(spawnCommands(f.agentId)).toHaveLength(0);
    const row = await committedAgent(f.agentId);
    expect(row.state).toBe("errored");
  });

  it("shares one lock order with a task-first kernel writer instead of deadlocking", async () => {
    const f = await fixture();
    const gate = barrier();

    // A stand-in for any ordinary kernel writer on this task: task, then
    // task_state, then the agent. Nothing exotic — that IS the order.
    const taskFirstWriter = (async () => {
      await racer.query("BEGIN");
      await racer.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.s.taskId]);
      await racer.query("SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE", [
        f.s.taskId,
      ]);
      await gate.wait;
      // Under the same order this takes the agent immediately: the signal is
      // still waiting on the task row and holds nothing. Under an agent-first
      // signal path the signal would hold this row and wait on the task, and
      // the two would wait on each other until Postgres killed one with 40P01.
      await racer.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [f.agentId]);
      await racer.query("COMMIT");
    })();

    const delivered = signal(f, OVERLOADED);
    expect(await env.waitUntilBlocked(signaller)).toContain(racer.pid);
    gate.release();
    await taskFirstWriter;
    await delivered;

    const row = await committedAgent(f.agentId);
    expect(row.state).toBe("errored");
    expect(row.retry_reason).toBe("overloaded");
    expect(row.restart_attempts).toBe(1);
  });
  it("pause wins after provider retry selection without spending retry markers or budget", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);
    const before = await committedAgent(f.agentId);
    const selected = barrier();
    const continueSelection = barrier();
    const retry = resumeRetryParkedAgent(contender.db, {
      agentId: f.agentId,
      testHooks: {
        afterSelection: async () => {
          selected.release();
          await continueSelection.wait;
        },
      },
    });
    const settledRetry = Promise.allSettled([retry]);
    await selected.wait;
    const gate = gateBeforeCommit(racer);
    const pause = pauseTaskExecution(gate.db, {
      taskId: f.s.taskId,
      userId: f.s.userId,
      commandId: crypto.randomUUID(),
    });
    const settledPause = Promise.allSettled([pause]);
    await gate.entered;
    continueSelection.release();
    try {
      await env.waitUntilBlocked(contender, { operation: retry });
    } finally {
      gate.release();
      await Promise.all([settledRetry, settledPause]);
    }
    expect((await settledRetry)[0].status).toBe("fulfilled");
    expect((await settledPause)[0].status).toBe("fulfilled");
    const after = await committedAgent(f.agentId);
    expect(after).toMatchObject({
      restart_attempts: before.restart_attempts,
      retry_not_before: before.retry_not_before,
      retry_reason: before.retry_reason,
      execution_generation: before.execution_generation,
      turn_incarnation_id: before.turn_incarnation_id,
    });
    expect(inputCommands(f.agentId)).toHaveLength(0);
    expect(spawnCommands(f.agentId)).toHaveLength(0);
    expect(
      (await racer.db.select().from(taskStates).where(eq(taskStates.taskId, f.s.taskId)))[0]
        ?.pausedAt,
    ).not.toBeNull();
    const effects = await racer.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.taskId, f.s.taskId));
    expect(
      effects.filter((e) => e.effectKind === "runtime_input" || e.effectKind === "runtime_spawn"),
    ).toHaveLength(0);
  });

  it("an expired quota reset while paused stays owed after exact exit and reconnect scans", async () => {
    const f = await fixture();
    await signaller.db
      .update(projects)
      .set({ autoResumeOnQuota: true })
      .where(eq(projects.id, f.s.projectId));
    await signal(f, {
      newState: "errored",
      errorType: "quota_exceeded",
      quotaResetTime: new Date(Date.now() + MINUTE_MS).toISOString(),
    });
    await pauseTaskExecution(racer.db, {
      taskId: f.s.taskId,
      userId: f.s.userId,
      commandId: crypto.randomUUID(),
    });
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(f.agentId),
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      }),
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.authority.connectionId,
        sessionAuthority: f.authority,
        signalId: testSignalId(nextSignal++),
      }),
    );
    await markerCameDue(f);
    const before = await committedAgent(f.agentId);
    vi.mocked(sendRuntimeCommand).mockClear();
    await readSchedulerRetryResumeCandidates(contender.db, {
      after: null,
      now: new Date(),
      runtimeId: f.runtimeId,
    });
    await resumeRetryParkedAgent(contender.db, { agentId: f.agentId });
    await resumeInterruptedAgents(contender.db, { runtimeId: f.runtimeId });
    expect(await committedAgent(f.agentId)).toEqual(before);
    expect(inputCommands(f.agentId)).toHaveLength(0);
    expect(spawnCommands(f.agentId)).toHaveLength(0);
    expect(stopCommands(f.agentId)).toHaveLength(0);
    expect(before.retry_not_before).not.toBeNull();
    expect(before.retry_reason).toBe("quota_exceeded");
  });
});
