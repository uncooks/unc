import { fixtureCodePin } from "../helpers/fixtures";
import { armRuntimeProcessingFailure } from "@/server/runtime/runtime-processing-failure";
import { lockLifecycleTaskPrefixState } from "@/server/lifecycle/owner-locks";
import { handleRuntimeProcessingFailure } from "@/server/engine/runtime-processing-failure";
import { claimEffects } from "@/server/task-state/effects/claim";
import { MAX_EFFECT_INTENTS } from "@/server/task-state/inert-input";
import type { ReportedProcessIdentity } from "@/server/runtime/runtime-processing-failure-contract";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import { formatTaskRef } from "@/lib/unc-ref";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import * as connectionModule from "@/server/runtime/connection";
import * as commandsModule from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import { PROVIDER_RETRY_MAX_ATTEMPTS, retryDelayMs } from "@/lib/agent-error-policy";
import { AGENT_ERROR_KINDS } from "@/lib/agent-error-kind";
import { requestDispatch } from "@/server/scheduler/wakeups";
/**
 * The 554 loop, end to end: a provider refuses a turn, the control plane arms a
 * retry, the scheduler picks the row up when it comes due, and the live process
 * is re-prompted.
 *
 * The incident this file exists for: a coordinator hit codex's
 * `serverOverloaded` and sat dead for twelve minutes. Three layers each
 * classified the error correctly and each assumed another layer owned recovery
 * — the resume scan only saw `quota_exceeded` because it keyed on the quota
 * column, `tryAutoRespawn` refused an agent whose process was still alive, and
 * the Slack allowlist dropped `overloaded` as a blip. Nobody was wrong. Nobody
 * acted. A human pressed Start.
 *
 * So the cases below are deliberately written across the seam rather than
 * inside any one of the three: signal in, row out, scan, resume, command. A
 * unit test of any single layer would have been green throughout the outage.
 *
 * **No `runSchedulerTick`.** `buildDeps` in `tests/scheduler/tick.test.ts` is
 * file-local and stubs `resumeRetryParked`, so a test built on it can only ever
 * prove selection. The exported candidate reader is called directly, the same
 * way `tick.test.ts` does for the keyset cases.
 *
 * **No `vi.setSystemTime`.** Two readers on this path take their `now` from the
 * database: owner facts call `taskStateDbNow(tx)`, which is literally `SELECT
 * now()`, and `quotaPausedUntilSql` is SQL `now()` per row. A fake clock moves
 * neither, so a test built on one asserts against the wrong instant and passes
 * for the wrong reason. Everything here is seeded relative to real time.
 *
 * The one concession: after asserting the thirty-second marker production
 * wrote, some cases wind that single column back by a minute. Sleeping thirty
 * seconds per case is not an option and nothing else about the row is touched —
 * `restart_attempts`, `retry_reason` and the three detail columns stay exactly
 * as the signal handler left them, which is what the resume path then reads.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  resultAttempts,
  schedulerWakeups,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
  todos,
  validationRounds,
  validations,
} from "@/server/db/schema";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import {
  armOriginKeyEffects,
  preallocateEffectIntents,
  stableTaskEffectOriginKey,
} from "@/server/task-state/effects/arm";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  buildMcpSession,
  childStatusEffects,
  makeWorkerValidator,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { RuntimeGitProvider } from "@/server/git/provider";
import {
  fixtureGitProbe,
  seedVerifiedGitTaskAgents,
  seedVerifiedGitCoordinator,
} from "../helpers/verified-git-execution";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { seedSubmittedGoalChildResult, seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { uiEventWireFromRowOrNull } from "@/server/ui/event-wire";
import {
  latestErrorDetailFromUiEvents,
  latestWorkingActivityFromUiEvents,
} from "@/lib/working-activity-from-ui-events";
import { mapUiEventWireToTranscriptEvent } from "@/lib/chat-transcript-events";
import {
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
  activeAgentsSignal,
  identifiedRuntimeSignal,
  testSignalContext,
  testSignalId,
} from "../helpers/runtime-signal";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { PGlite } from "@electric-sql/pglite";

vi.mock("@/server/runtime/commands", { spy: true });

vi.mock("@/server/runtime/connection", { spy: true });

import { sendRuntimeCommand } from "@/server/runtime/commands";
import { CommandAckLostError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import {
  isRuntimeConnected,
  resetRuntimeConnectionsForTests,
  markRuntimeReady,
  localReadySessions,
} from "@/server/runtime/connection";
import { invalidateAgentExecutionTargets } from "@/server/engine/agent-execution-repo";
import { resumeInterruptedAgents, tryAutoRespawn } from "@/server/engine/lifecycle";
import { resumeRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import {
  armAgentSpawnRepairInTransaction,
  dispatchManualAgentSpawn,
} from "@/server/engine/spawn-repair";
import * as spawnRepairModule from "@/server/engine/spawn-repair";
import { runQuiescenceForTask } from "../helpers/quiescence-job";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import {
  handleRuntimeSignal,
  handleRuntimeSocketClosed,
  parseRuntimeAgentExitRepairKey,
  runRuntimeAgentExitFollowup,
} from "@/server/runtime/signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { readSchedulerRetryResumeCandidates } from "@/server/scheduler/tick";
import { resolveTaskState } from "@/server/task-state/resolve";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import {
  openRound,
  promoteDeferredValidationPasses,
  settleRoundIfTerminal,
} from "@/server/engine/validation-rounds";
import { runValidationCancellation } from "../helpers/validation-cancellation";
import { failRunningValidationsForAgent, requestValidation } from "@/server/engine/validation";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import {
  loadActiveValidatorAuthority,
  validatorPassBinding,
} from "@/server/mcp/validator-authority";
import { assertValidatorPassBinding } from "@/server/engine/validator-pass-authority";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { resetCounterForUserAction } from "@/server/engine/system-input-counter";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { NO_RECOVERY_SETTLE_SECONDS } from "@/server/engine/coordinator-exhaustion";

let pglite: PGlite | undefined;

beforeEach(() => {
  vi.mocked(connectionModule.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connectionModule.runtimeHasCapability).mockImplementation(() => true);
  vi.mocked(connectionModule.authorityForRuntime).mockImplementation((runtimeId) => ({
    runtimeId,
    connectionId: TEST_CONNECTION_ID,
    activeConnectionSeq: 0,
    assertHeld: () => Promise.resolve(),
    runFenced: <T>(db: AppDb, fn: (tx: AppDbOrTx) => Promise<T>) => db.transaction(fn),
  }));
  checkedSpyOn(commandsModule, "sendRuntimeCommand");

  resetRuntimeConnectionsForTests();
  vi.clearAllMocks();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
  const probe = vi.spyOn(RuntimeGitProvider.prototype, "probe").mockImplementation(fixtureGitProbe);
  return () => {
    probe.mockRestore();
  };
});

afterEach(async () => {
  await destroyTestDatabase(pglite);
  pglite = undefined;
});

const MINUTE_MS = 60_000;

interface Fixture {
  db: TestDb;
  s: ScaffoldResult;
  runtimeId: string;
  /** The coordinator, unless a case says otherwise. */
  agentId: number;
  /** Present only when the fixture was asked for a worker. */
  workerId?: number;
  /** The goal owning this task, present only for a goal-child fixture. */
  goal?: ScaffoldResult;
}

/**
 * One running task whose coordinator is alive on a connected runtime.
 *
 * `pid` is set because that is what makes this the 554 shape rather than a
 * crash: the process is up, the model provider is the thing saying no. Every
 * layer that would otherwise recover — `tryAutoRespawn` in particular — refuses
 * an agent with a live pid, which is exactly why the retry marker had to exist.
 *
 * `lastSpawnAt` is pushed an hour back so the resume warm-up window cannot
 * swallow a `quota_exceeded` case, and `lastUsageProbeAt` is stamped so the
 * fire-and-forget Claude usage probe stays in cooldown and leaves no query in
 * flight when PGlite closes.
 */
async function fixture(
  opts: {
    withWorker?: boolean;
    parkedWorker?: boolean;
    taskStatus?: "planning" | "running" | "review";
    goalChild?: boolean;
  } = {},
): Promise<Fixture> {
  const created = await createTestDatabase();
  pglite = created.pglite;
  const db = created.db;
  const goal = opts.goalChild
    ? await scaffoldTask(db, { withWorker: false, taskNumber: 1, taskSlug: "goal-1" })
    : undefined;
  if (goal) await updateTaskPolicy(db, goal.taskId, { kind: "goal" });
  const s = await scaffoldTask(db, {
    taskStatus: opts.taskStatus ?? "running",
    withWorker: opts.withWorker ?? false,
    ...(goal
      ? { accountId: goal.accountId, userId: goal.userId, taskNumber: 2, taskSlug: "child-1" }
      : {}),
  });
  if (goal) {
    await updateTaskPolicy(db, s.taskId, {
      projectId: goal.projectId,
      goalTaskId: goal.taskId,
      relatedTaskId: goal.taskId,
    });
    s.projectId = goal.projectId;
  }
  await seedVerifiedGitTaskAgents(db, s);
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
    availableAdapters: [
      {
        id: "claude",
        name: "Claude",
        models: [
          { efforts: [], id: "opus" },
          { efforts: [], id: "sonnet" },
        ],
      },
    ],
  });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      connectionLeaseAt: new Date(),
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
      lastUsageProbeAt: new Date(),
    })
    .where(eq(runtimes.id, runtimeId));
  await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
  markRuntimeReady(runtimeId, TEST_CONNECTION_ID, 0);
  if (s.worker && opts.parkedWorker) {
    // Pre-created or recycled: placed on the runtime, no process behind it.
    await db
      .update(agents)
      .set({ runtimeId, state: "unknown", pid: null })
      .where(eq(agents.id, s.worker.id));
  }
  const liveAgentIds = [s.coordinator.id, ...(s.worker && !opts.parkedWorker ? [s.worker.id] : [])];
  for (const agentId of liveAgentIds) {
    await db
      .update(agents)
      .set({
        runtimeId,
        state: "working",
        pid: 4242,
        // Must match the incarnation `identifiedRuntimeSignal` stamps, or every
        // frame below is dropped at the turn-identity fence before it is read.
        turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        lastSpawnAt: new Date(Date.now() - 60 * MINUTE_MS),
        sessionId: `sess-${ulid()}-${String(agentId)}`,
      })
      .where(eq(agents.id, agentId));
    await seedAgentLifecycleProjection(db, agentId);
    const [spawned] = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.agentId, agentId), eq(events.eventType, "AgentLifecycleSpawned")));
    if (spawned) {
      const lastSpawnAt = new Date(Date.now() - 60 * MINUTE_MS);
      await db.update(events).set({ createdAt: lastSpawnAt }).where(eq(events.id, spawned.id));
      await db.update(agents).set({ lastSpawnAt }).where(eq(agents.id, agentId));
    }
  }
  return { db, s, runtimeId, agentId: s.coordinator.id, workerId: s.worker?.id, goal };
}

let nextSignalSequence = 1;

/** Deliver one `AgentStateChanged` exactly as a runtime would. */
async function signal(
  f: Fixture,
  state: Record<string, string | number>,
  agentId?: number,
  sample?: { rssBytes: number; cpuPercent?: number },
) {
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "AgentStateChanged",
      agentId: String(agentId ?? f.agentId),
      state,
      ...sample,
    }),
    testSignalContext({
      runtimeId: f.runtimeId,
      signalId: testSignalId(nextSignalSequence++),
      acceptHandshake: () => {
        throw new Error("acceptHandshake should not be called for AgentStateChanged");
      },
    }),
  );
  // Await registered follow-ups before assertions and PGlite teardown.
  await flushBackgroundWork();
}

/** Frames from the current replacement rather than the fixture's first process. */
async function currentSignal(
  f: Fixture,
  state: Record<string, string | number>,
  turnEpoch: number,
  startedDeliveryId?: string,
) {
  const owner = await row(f);
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "AgentStateChanged",
      agentId: String(f.agentId),
      state,
      turnEpoch,
      executionGeneration: owner.executionGeneration,
      spawnIncarnationId: owner.turnIncarnationId,
      ...(startedDeliveryId === undefined ? {} : { startedDeliveryId }),
    }),
    testSignalContext({ runtimeId: f.runtimeId, signalId: testSignalId(nextSignalSequence++) }),
  );
  await flushBackgroundWork();
}

/** The runtime's socket closes with its durable session authority. */
async function socketLost(f: Fixture) {
  await handleRuntimeSocketClosed(
    f.runtimeId,
    sessionAuthority(f.runtimeId, TEST_CONNECTION_ID, 0),
  );
  await flushBackgroundWork();
}

/** The runtime reconnects and reports `snapshot` as its live agents. */
async function reconnectWith(f: Fixture, snapshot: Parameters<typeof activeAgentsSignal>[0]) {
  await f.db
    .update(runtimes)
    .set({
      status: "connected",
      connectionLeaseAt: new Date(),
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 0,
    })
    .where(eq(runtimes.id, f.runtimeId));
  markRuntimeReady(f.runtimeId, TEST_CONNECTION_ID, 0);
  await handleRuntimeSignal(
    activeAgentsSignal(snapshot),
    testSignalContext({ runtimeId: f.runtimeId, signalId: testSignalId(nextSignalSequence++) }),
  );
  await flushBackgroundWork();
}

/**
 * The replacement reports AgentSpawned. Held pending input drains post-commit;
 * a runtime_input that waited for process evidence frames on the next pass.
 */
async function spawnedReplacement(f: Fixture) {
  const owner = await row(f);
  await handleRuntimeSignal(
    identifiedRuntimeSignal({
      type: "AgentSpawned",
      agentId: String(f.agentId),
      executionGeneration: owner.executionGeneration,
      spawnIncarnationId: owner.turnIncarnationId,
      turnEpoch: 0,
      pid: 5253,
    }),
    testSignalContext({ runtimeId: f.runtimeId, signalId: testSignalId(nextSignalSequence++) }),
  );
  await flushBackgroundWork();
  const inputs = await f.db
    .select({ id: taskEffects.id })
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.agentId, String(f.agentId)),
        eq(taskEffects.effectKind, "runtime_input"),
        eq(taskEffects.state, "pending"),
      ),
    );
  for (const input of inputs) await rearmEffect(f.db, input.id, { availableAt: new Date(0) });
  await runEffectSweep(f.db, {
    effectIds: inputs.map((input) => input.id),
    kinds: ["runtime_input"],
  });
}

/** The `serverOverloaded` frame from the 554 event log, verbatim. */
const OVERLOADED = {
  newState: "errored",
  errorType: "overloaded",
  providerCode: "serverOverloaded",
  errorMessage: "Selected model is at capacity.",
} as const;

async function row(f: Fixture, agentId?: number) {
  const [r] = await f.db
    .select()
    .from(agents)
    .where(eq(agents.id, agentId ?? f.agentId))
    .limit(1);
  if (!r) throw new Error("agent row missing");
  return r;
}

/** Agent ids the retry-resume scan admits right now. */
async function selectedAgentIds(f: Fixture, now = new Date()): Promise<number[]> {
  const rows = await readSchedulerRetryResumeCandidates(f.db, {
    after: null,
    now,
    runtimeId: f.runtimeId,
  });
  return rows.map((r) => r.agentId);
}

/**
 * Wind the marker back past due.
 *
 * The only column touched, and only because the alternative is sleeping for the
 * backoff the production code just chose. Everything the resume path reads
 * beside it — state, generation, incarnation, reason, attempts — is left as the
 * signal handler wrote it.
 */
async function markerCameDue(f: Fixture, agentId?: number): Promise<void> {
  await f.db
    .update(agents)
    .set({ retryNotBefore: new Date(Date.now() - MINUTE_MS) })
    .where(eq(agents.id, agentId ?? f.agentId));
}

/**
 * The health/attention pair the task derives right now.
 *
 * `errored` with nothing armed is the shape the derivation turns into
 * `degraded` + `recovery`, and that pair is the ONLY thing that tells a human
 * the retry loop has given up. Every case below that stops arming asserts it,
 * because a marker-clearing bug and a marker-that-never-fires bug look
 * identical on the agent row and differ only here.
 */
async function healthOf(f: Fixture): Promise<{ health: string; attention: readonly string[] }> {
  const state = await resolveTaskState(f.db, f.s.taskId);
  if (state === null) throw new Error("task state missing");
  return { health: state.health, attention: state.attention };
}

function sendInputCalls(agentId: number) {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(
      ([, command]) =>
        (command as { type?: string; agentId?: string }).type === "SendInput" &&
        (command as { agentId?: string }).agentId === String(agentId),
    );
}

/** The armed coordinator exhaustion closes of the fixture task. */
async function exhaustionEffects(f: Fixture) {
  return f.db
    .select()
    .from(taskEffects)
    .where(
      and(
        eq(taskEffects.taskId, f.s.taskId),
        eq(taskEffects.effectKind, "coordinator_exhaustion_failure"),
      ),
    );
}

/** Run the armed exhaustion closes through the real effect dispatcher. */
async function runExhaustionEffects(f: Fixture, effectIds?: string[]) {
  await runEffectSweep(f.db, {
    kinds: ["coordinator_exhaustion_failure"],
    ...(effectIds ? { effectIds } : {}),
  });
}

async function closureOf(f: Fixture) {
  const [state] = await f.db
    .select({
      phase: taskStates.phase,
      outcome: taskStates.outcome,
      closureCause: taskStates.closureCause,
    })
    .from(taskStates)
    .where(eq(taskStates.taskId, f.s.taskId));
  return state;
}

async function taskFailures(f: Fixture) {
  return f.db
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, f.s.taskId), eq(events.eventType, "TaskFailed")));
}

// ---------------------------------------------------------------------------
// The loop that did not close
// ---------------------------------------------------------------------------

describe("a provider overload, from the wire to the re-prompt", () => {
  it("keeps a due retry parked when pause wins after selection", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);
    const before = await row(f);
    vi.mocked(sendRuntimeCommand).mockClear();
    await resumeRetryParkedAgent(f.db, {
      agentId: f.agentId,
      testHooks: {
        afterSelection: async () => {
          await f.db
            .update(taskStates)
            .set({ pausedAt: new Date(), pausedBy: "member" })
            .where(eq(taskStates.taskId, f.s.taskId));
        },
      },
    });
    const after = await row(f);
    expect(after.retryNotBefore).toEqual(before.retryNotBefore);
    expect(after.retryReason).toBe(before.retryReason);
    expect(after.executionGeneration).toBe(before.executionGeneration);
    expect(after.restartAttempts).toBe(before.restartAttempts);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("rolls a retry deadline wakeup back with its runtime signal", async () => {
    const f = await fixture();
    await f.db.transaction((tx) =>
      requestDispatch(tx, f.runtimeId, { dueAt: new Date("2035-01-01Z") }),
    );
    const before = await f.db.select().from(schedulerWakeups);
    const transaction = f.db.transaction.bind(f.db);
    let rollbackInjected = false;
    const rollback = vi.spyOn(f.db, "transaction").mockImplementation((run, config) =>
      transaction(async (tx) => {
        await run(tx);
        // Dispatch demand flushes only after this transaction body returns.
        expect(await tx.select().from(schedulerWakeups)).toEqual(before);
        rollbackInjected = true;
        throw new Error("producer rollback");
      }, config),
    );
    try {
      await signal(f, OVERLOADED).catch(() => undefined);
    } finally {
      rollback.mockRestore();
    }
    expect(rollbackInjected).toBe(true);
    expect(await f.db.select().from(schedulerWakeups)).toEqual(before);
    expect((await row(f)).retryNotBefore).toBeNull();
    await signal(f, OVERLOADED);
    const [committed] = await f.db.select().from(schedulerWakeups);
    expect(committed?.seq).toBeGreaterThan(before[0]?.seq ?? 0);
    const retryNotBefore = (await row(f)).retryNotBefore;
    if (!retryNotBefore || !committed?.dueAt || !before[0]?.dueAt) {
      throw new Error("retry signal did not retain dispatch demand");
    }
    expect(committed.dueAt.getTime()).toBeLessThanOrEqual(retryNotBefore.getTime());
    expect(committed.dueAt.getTime()).toBeLessThanOrEqual(before[0].dueAt.getTime());
  });

  it("arms a thirty-second retry on the live process instead of leaving it parked forever", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);

    const armed = await row(f);
    expect(armed.state).toBe("errored");
    // The process never died. Every recovery path that keys on a dead process
    // — `tryAutoRespawn`, `resumeInterruptedAgents` — is out of the running by
    // construction, which is the whole reason the marker has to be armed here.
    expect(armed.pid).toBe(4242);
    expect(armed.retryReason).toBe("overloaded");
    expect(armed.restartAttempts).toBe(1);
    expect(armed.lastErrorKind).toBe("overloaded");
    expect(armed.lastErrorProviderCode).toBe("serverOverloaded");
    expect(armed.lastErrorMessage).toBe("Selected model is at capacity.");
    // `agents.error_type` is control-plane-only and holds `nudge_loop` /
    // `execution_repo_invalidated`. A provider kind landing there would trip
    // two partial indexes and about 25 readers that treat it as a durable fence.
    expect(armed.errorType).toBeNull();
    const marker = armed.retryNotBefore?.getTime();
    if (marker === undefined) throw new Error("expected an armed retry marker");
    if (!armed.runtimeObservedAt) throw new Error("expected the producer observation clock");
    expect(marker - armed.runtimeObservedAt.getTime()).toBe(30_000);

    // An agent erroring is not a task ending. The task stays open, which is
    // precisely why nothing else spoke up during the outage.
    const state = await resolveTaskState(f.db, f.s.taskId);
    expect(state?.phase).not.toBe("closed");
    expect(state?.health).toBe("healthy");

    // Nothing has been sent yet: the marker is in the future.
    expect(await selectedAgentIds(f)).toEqual([]);
    expect(sendInputCalls(f.agentId)).toHaveLength(0);
  });

  it.each([false, true])(
    "replaces the old process and sends one Continue (deferred wake with obsolete signal: %s)",
    async (deferred) => {
      const f = await fixture();
      await signal(f, OVERLOADED);
      await markerCameDue(f);

      expect(await selectedAgentIds(f)).toEqual([f.agentId]);

      await resumeRetryParkedAgent(f.db, { agentId: f.agentId });

      expect(sendInputCalls(f.agentId)).toHaveLength(0);
      const stop = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.find(([, command]) => command.type === "StopAgent");
      expect(stop?.[1]).toMatchObject({
        agentId: String(f.agentId),
        expectedExecutionGeneration: 0,
        expectedSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
      });

      const stopping = await row(f);
      if (!stopping.lastLifecycleEventId || !stopping.turnIncarnationId) {
        throw new Error("old process lifecycle identity missing");
      }
      await f.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.s.taskId,
          agentId: f.agentId,
          dedupeKey: `provider-retry-exit:${String(f.agentId)}`,
          previousLifecycleEventId: stopping.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: f.agentId,
            runtimeId: f.runtimeId,
            executionGeneration: stopping.executionGeneration,
            spawnIncarnationId: stopping.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
      vi.mocked(sendRuntimeCommand).mockClear();

      let acceptedSpawns = 0;
      const acceptedInputs: ReturnType<typeof sendInputCalls> = [];
      let refusedFirstSpawn = false;
      if (deferred) {
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[1].type === "SpawnAgent" && !refusedFirstSpawn) {
            refusedFirstSpawn = true;
            throw new CommandNotDispatchedError("replacement socket refused before write");
          }
          const ack = await acceptRuntimeCommand(...args);
          if (args[1].type === "SpawnAgent") acceptedSpawns++;
          if (args[1].type === "SendInput") acceptedInputs.push(args);
          return ack;
        });
      }
      await resumeRetryParkedAgent(f.db, { agentId: f.agentId });

      if (deferred) {
        const retryEffects = await f.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, f.s.taskId));
        const wake = retryEffects.find(
          (effect) =>
            effect.effectKind === "runtime_wake" && effect.originKey.startsWith("retry_resume:"),
        );
        if (!wake) throw new Error("missing scheduled retry wake");
        expect(wake.state).toBe("pending");
        expect(refusedFirstSpawn).toBe(true);
        expect(acceptedSpawns).toBe(0);
        expect(acceptedInputs).toHaveLength(0);
        const beforeLateSignal = await row(f);
        expect(beforeLateSignal).toMatchObject({
          state: "unknown",
          pid: null,
          retryNotBefore: null,
        });

        await signal(f, { newState: "idle" });
        const afterLateSignal = await row(f);
        expect(afterLateSignal.lastLifecycleEventId).not.toBe(
          beforeLateSignal.lastLifecycleEventId,
        );
        expect(afterLateSignal).toMatchObject({
          executionGeneration: beforeLateSignal.executionGeneration,
          turnIncarnationId: beforeLateSignal.turnIncarnationId,
          state: "unknown",
          pid: null,
        });

        await rearmEffect(f.db, wake.id, { availableAt: new Date(0), clearRetryGate: true });
        await runEffectSweep(f.db, { effectIds: [wake.id], kinds: ["runtime_wake"] });
        expect(acceptedSpawns).toBe(1);
        await spawnedReplacement(f);
      }

      const inputs = deferred ? acceptedInputs : sendInputCalls(f.agentId);
      expect(inputs).toHaveLength(1);
      expect(inputs[0]?.[1]).toMatchObject({ type: "SendInput", text: "continue" });
      // The continue reaches the chat and the runtime input names its row.
      const continues = await f.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.s.taskId), eq(events.eventType, "SystemInput")));
      const continueRows = continues.filter(
        (event) =>
          event.payload.type === "SystemInput" && event.payload.kind === "resume_continue_nudge",
      );
      expect(continueRows).toHaveLength(1);
      expect(continueRows[0]?.payload).toMatchObject({ text: "continue" });
      expect(inputs[0]?.[1]).toMatchObject({ triggeringEventId: continueRows[0]?.id });
      const resumed = await row(f);
      expect(resumed.state).toBe(deferred ? "working" : "unknown");
      expect(resumed.executionGeneration).toBe(1);
      expect(resumed.turnIncarnationId).not.toBe(TEST_SPAWN_INCARNATION_ID);
      expect(inputs[0]?.[1]).toMatchObject({
        expectedExecutionGeneration: resumed.executionGeneration,
        expectedSpawnIncarnationId: resumed.turnIncarnationId,
      });
      expect(resumed.retryNotBefore).toBeNull();
      expect(resumed.retryReason).toBeNull();
      expect(resumed.lastErrorKind).toBeNull();
      expect(resumed.lastErrorProviderCode).toBeNull();
      expect(resumed.lastErrorMessage).toBeNull();

      // Selected once, resumed once. The scan must not keep handing the row back.
      expect(await selectedAgentIds(f)).toEqual([]);

      // And the dispatch left nothing for a human. `runtime_input` is
      // `retry: "manual_only"`, so an ack lost after dispatch is ambiguous and
      // never replayed — it lands as `recovery` on the attention axis instead.
      // The happy path must not produce that.
      expect(await healthOf(f)).toEqual({ health: "healthy", attention: [] });
    },
  );

  it.each([
    { facts: ["spawned", "idle"] as const, continues: 1 },
    { facts: ["spawned", "old-exit", "idle"] as const, continues: 1 },
    { facts: ["spawned", "exited"] as const, continues: 0 },
  ])(
    "judges the continue by the replacement facts that land before its ACK: $facts",
    async ({ facts, continues }) => {
      const f = await fixture();
      await signal(f, OVERLOADED);
      await markerCameDue(f);
      await resumeRetryParkedAgent(f.db, { agentId: f.agentId });
      const stopping = await row(f);
      if (!stopping.lastLifecycleEventId || !stopping.turnIncarnationId) {
        throw new Error("old process lifecycle identity missing");
      }
      await f.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.s.taskId,
          agentId: f.agentId,
          dedupeKey: `provider-retry-ack-exit:${String(f.agentId)}`,
          previousLifecycleEventId: stopping.lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: f.agentId,
            runtimeId: f.runtimeId,
            executionGeneration: stopping.executionGeneration,
            spawnIncarnationId: stopping.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
      vi.mocked(sendRuntimeCommand).mockClear();

      // The replacement reports itself while the wake sweep still waits on the
      // SpawnAgent ACK, so the input sweep reads these facts.
      let reported = false;
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type !== "SpawnAgent") return ack;
        for (const fact of facts) {
          const current = await row(f);
          if (!current.lastLifecycleEventId || !current.turnIncarnationId) {
            throw new Error("replacement identity missing");
          }
          const identity = {
            agentId: f.agentId,
            runtimeId: f.runtimeId,
            executionGeneration: current.executionGeneration,
            spawnIncarnationId: current.turnIncarnationId,
          };
          const oldProcess = {
            ...identity,
            executionGeneration: current.executionGeneration - 1,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          };
          const payload =
            fact === "old-exit"
              ? {
                  type: "AgentLifecycleExited" as const,
                  ...oldProcess,
                  exitCode: 0,
                  signal: null,
                  reason: "stopped" as const,
                }
              : fact === "spawned"
                ? { type: "AgentLifecycleSpawned" as const, ...identity, pid: 5252, turnEpoch: 0 }
                : fact === "idle"
                  ? {
                      type: "AgentLifecycleStateChanged" as const,
                      ...identity,
                      turnEpoch: 0,
                      state: "idle" as const,
                    }
                  : {
                      type: "AgentLifecycleExited" as const,
                      ...identity,
                      exitCode: 1,
                      signal: null,
                      reason: "error" as const,
                    };
          await f.db.transaction((tx) =>
            appendAndProjectAgentLifecycle(tx, {
              taskId: f.s.taskId,
              agentId: f.agentId,
              dedupeKey: `provider-retry-ack-${fact}:${String(f.agentId)}`,
              previousLifecycleEventId: current.lastLifecycleEventId,
              source: "runtime",
              payload,
            }),
          );
        }
        reported = true;
        return ack;
      });

      try {
        await resumeRetryParkedAgent(f.db, { agentId: f.agentId });
      } finally {
        vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      }

      expect(reported).toBe(true);
      expect(sendInputCalls(f.agentId)).toHaveLength(continues);
    },
  );

  it("sends nothing and keeps the marker when the runtime is not connected", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);

    vi.mocked(isRuntimeConnected).mockReturnValue(false);
    await resumeRetryParkedAgent(f.db, { agentId: f.agentId });

    expect(sendInputCalls(f.agentId)).toHaveLength(0);
    const kept = await row(f);
    expect(kept.state).toBe("errored");
    // Transient. The runtime comes back and the next tick tries again; dropping
    // the marker here would strand the agent for good.
    expect(kept.retryNotBefore).not.toBeNull();
    expect(kept.retryReason).toBe("overloaded");
    expect(await f.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.s.taskId))).toEqual(
      [],
    );
  });

  it("does not select a marker that is still in the future", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);

    expect(await selectedAgentIds(f)).toEqual([]);
    // And the reader is not vacuously empty — it finds the same row a minute on.
    expect(await selectedAgentIds(f, new Date(Date.now() + MINUTE_MS))).toEqual([f.agentId]);
  });

  it("refuses to resume an agent with no turn incarnation", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);
    // No incarnation means no turn to continue: `SendInput` would land in a
    // session the control plane cannot name.
    await f.db.update(agents).set({ turnIncarnationId: null }).where(eq(agents.id, f.agentId));

    await resumeRetryParkedAgent(f.db, { agentId: f.agentId });

    expect(sendInputCalls(f.agentId)).toHaveLength(0);
    expect((await row(f)).state).toBe("errored");
  });

  it.each(AGENT_ERROR_KINDS)(
    "keeps %s errored across the provider's immediate Idle",
    async (kind) => {
      const f = await fixture();
      await currentSignal(
        f,
        {
          newState: "errored",
          errorType: kind,
          providerCode: "ScriptedError",
          quotaResetTime: new Date(Date.now() + MINUTE_MS).toISOString(),
        },
        1,
      );
      const before = await row(f);
      await currentSignal(f, { newState: "idle" }, 1);
      const after = await row(f);
      expect(after).toMatchObject({
        state: "errored",
        retryNotBefore: before.retryNotBefore,
        retryReason: before.retryReason,
        lastErrorKind: before.lastErrorKind,
        restartAttempts: before.restartAttempts,
      });
    },
  );

  it.each(["errored", "unknown"] as const)(
    "keeps a due retry marker when an %s process reports Idle",
    async (state) => {
      const f = await fixture();
      await currentSignal(f, OVERLOADED, 1);
      await markerCameDue(f);
      await f.db.update(agents).set({ state }).where(eq(agents.id, f.agentId));
      const before = await row(f);
      await currentSignal(f, { newState: "idle" }, 1);
      expect(await row(f)).toMatchObject({
        state,
        retryNotBefore: before.retryNotBefore,
        retryReason: "overloaded",
        restartAttempts: 1,
      });
    },
  );

  it("resets only the provider streak after Working and Idle complete an input turn", async () => {
    const f = await fixture();
    await f.db.update(agents).set({ autoStartCount: 23 }).where(eq(agents.id, f.agentId));
    await currentSignal(f, OVERLOADED, 1);
    await currentSignal(f, { newState: "working" }, 2);
    expect(await row(f)).toMatchObject({
      state: "working",
      retryNotBefore: null,
      restartAttempts: 1,
    });
    await currentSignal(f, { newState: "idle" }, 2);
    expect(await row(f)).toMatchObject({
      state: "idle",
      restartAttempts: 0,
      autoStartCount: 23,
    });
    expect(await healthOf(f)).toEqual({ health: "healthy", attention: [] });
    await currentSignal(f, OVERLOADED, 3);
    const rearmed = await row(f);
    expect(rearmed.restartAttempts).toBe(1);
    expect(rearmed.autoStartCount).toBe(23);
    expect(rearmed.retryReason).toBe("overloaded");
    if (!rearmed.retryNotBefore || !rearmed.runtimeObservedAt)
      throw new Error("Retry clocks missing");
    expect(rearmed.retryNotBefore.getTime() - rearmed.runtimeObservedAt.getTime()).toBe(30_000);
  });

  it("keeps attempts 1..5 through replacement readiness Idle and exhausts the sixth error", async () => {
    const f = await fixture();
    await f.db
      .update(agents)
      .set({ autoStartCount: AUTO_START_MAX - PROVIDER_RETRY_MAX_ATTEMPTS })
      .where(eq(agents.id, f.agentId));
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type === "SpawnAgent") {
        const owner = await row(f);
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentSpawned",
            agentId: String(f.agentId),
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: owner.turnIncarnationId,
            turnEpoch: 0,
            pid: 5252,
            worktreeName: "retry",
            worktreePath: "/tmp/retry",
          }),
          testSignalContext({
            runtimeId: f.runtimeId,
            signalId: testSignalId(nextSignalSequence++),
          }),
        );
        const attempts = (await row(f)).restartAttempts;
        await currentSignal(f, { newState: "starting" }, 0);
        await currentSignal(f, { newState: "idle" }, 0);
        expect((await row(f)).restartAttempts).toBe(attempts);
      }
      return ack;
    });
    for (let occurrence = 1; occurrence <= 6; occurrence++) {
      await currentSignal(f, OVERLOADED, 1);
      const errored = await row(f);
      expect(errored.restartAttempts).toBe(Math.min(occurrence, PROVIDER_RETRY_MAX_ATTEMPTS));
      if (occurrence <= 5) {
        if (!errored.retryNotBefore || !errored.runtimeObservedAt)
          throw new Error("Retry clocks missing");
        expect(errored.retryNotBefore.getTime() - errored.runtimeObservedAt.getTime()).toBe(
          [30_000, 120_000, 300_000, 600_000, 900_000][occurrence - 1],
        );
        expect(errored.retryReason).toBe("overloaded");
      }
      await currentSignal(f, { newState: "idle" }, 1);
      expect((await row(f)).state).toBe("errored");
      if (occurrence === 6) {
        expect((await row(f)).retryNotBefore).toBeNull();
        expect(await healthOf(f)).toEqual({ health: "degraded", attention: ["recovery"] });
        const [armed] = await exhaustionEffects(f);
        expect(armed?.payload).toMatchObject({
          agentId: f.agentId,
          reason: "retries",
          errorKind: "overloaded",
          restartAttempts: PROVIDER_RETRY_MAX_ATTEMPTS,
        });
        await runExhaustionEffects(f);
        expect(await closureOf(f)).toEqual({
          phase: "closed",
          outcome: "error",
          closureCause: "runtime",
        });
        expect(await exhaustionEffects(f)).toEqual([
          expect.objectContaining({ state: "succeeded" }),
        ]);
        const failures = await taskFailures(f);
        expect(failures).toHaveLength(1);
        expect(failures[0]?.payload).toMatchObject({
          cause: "runtime",
          failureReason: "coordinator provider retries exhausted (overloaded)",
        });
        break;
      }
      expect(await exhaustionEffects(f)).toEqual([]);
      await markerCameDue(f);
      await currentSignal(f, { newState: "idle" }, 1);
      expect((await row(f)).retryNotBefore).not.toBeNull();
      await resumeRetryParkedAgent(f.db, { agentId: f.agentId });
      const stopping = await row(f);
      if (!stopping.lastLifecycleEventId || !stopping.turnIncarnationId)
        throw new Error("missing stopped process");
      await f.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.s.taskId,
          agentId: f.agentId,
          previousLifecycleEventId: stopping.lastLifecycleEventId,
          dedupeKey: `retry-budget-exit:${occurrence}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleExited",
            agentId: f.agentId,
            runtimeId: f.runtimeId,
            executionGeneration: stopping.executionGeneration,
            spawnIncarnationId: stopping.turnIncarnationId,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
      await resumeRetryParkedAgent(f.db, { agentId: f.agentId });
      expect(sendInputCalls(f.agentId).at(-1)?.[1]).toMatchObject({
        type: "SendInput",
        text: "continue",
      });
      expect(await row(f)).toMatchObject({
        restartAttempts: occurrence,
        autoStartCount: AUTO_START_MAX - PROVIDER_RETRY_MAX_ATTEMPTS + occurrence,
      });
      await currentSignal(f, { newState: "working" }, 1);
    }
  });

  it("stops arming once the restart budget is spent", async () => {
    const f = await fixture();
    await f.db
      .update(agents)
      .set({ autoStartCount: AUTO_START_MAX - 1 })
      .where(eq(agents.id, f.agentId));
    // Distinct classifications exercise the occurrence gate on one process.
    await signal(f, OVERLOADED);
    expect((await row(f)).restartAttempts).toBe(1);
    await signal(f, { newState: "errored", errorType: "network" });
    const second = await row(f);
    expect(second.restartAttempts).toBe(2);
    expect(second.retryReason).toBe("network");
    if (!second.retryNotBefore || !second.runtimeObservedAt)
      throw new Error("Retry clocks missing");
    expect(second.retryNotBefore.getTime() - second.runtimeObservedAt.getTime()).toBe(120_000);
    await signal(f, { newState: "errored", errorType: "rate_limited" });
    const third = await row(f);
    expect(third.restartAttempts).toBe(3);
    expect(third.retryReason).toBe("rate_limited");
    if (!third.retryNotBefore || !third.runtimeObservedAt) throw new Error("Retry clocks missing");
    expect(third.retryNotBefore.getTime() - third.runtimeObservedAt.getTime()).toBe(300_000);
    await signal(f, OVERLOADED);
    await signal(f, { newState: "errored", errorType: "network" });
    const fifth = await row(f);
    expect(fifth.restartAttempts).toBe(5);
    if (!fifth.retryNotBefore || !fifth.runtimeObservedAt) throw new Error("Retry clocks missing");
    expect(fifth.retryNotBefore.getTime() - fifth.runtimeObservedAt.getTime()).toBe(900_000);

    await signal(f, OVERLOADED);

    const spent = await row(f);
    expect(spent.state).toBe("errored");
    expect(spent.restartAttempts).toBe(5);
    expect(spent.autoStartCount).toBe(AUTO_START_MAX - 1);
    expect(spent.errorType).toBe("restart_loop");
    // Errored with nothing armed. That is the shape a human has to be told
    // about, and the scheduler must stop coming back for it.
    expect(spent.retryNotBefore).toBeNull();
    expect(spent.retryReason).toBeNull();
    expect(spent.lastErrorKind).toBe("overloaded");
    expect(await selectedAgentIds(f, new Date(Date.now() + 60 * MINUTE_MS))).toEqual([]);
    // Twelve minutes of silence is what the old behaviour bought. This is the
    // line that replaces it.
    expect(await healthOf(f)).toEqual({ health: "degraded", attention: ["recovery"] });
  });

  it.each([
    [
      "quota report with a reset time",
      () => ({
        newState: "errored",
        errorType: "quota_exceeded",
        quotaResetTime: new Date(Date.now() + MINUTE_MS).toISOString(),
      }),
    ],
    ["overload", () => OVERLOADED],
  ])("arms no retry from a late %s after retirement", async (_label, fault) => {
    const f = await fixture({ withWorker: true });
    const workerId = f.workerId;
    if (workerId === undefined) throw new Error("fixture: expected worker");
    await signal(f, fault(), workerId);
    expect((await row(f, workerId)).retryNotBefore).not.toBeNull();
    const { retireAgent } = await import("@/server/engine/agent-retire");
    await retireAgent(f.db, await row(f, workerId), { reason: "stop", source: "agent" });
    expect(await row(f, workerId)).toMatchObject({ retryNotBefore: null, stopReason: "retired" });
    const buried = await healthOf(f);
    expect(buried.attention).not.toContain("recovery");
    await signal(f, fault(), workerId);
    expect(await row(f, workerId)).toMatchObject({
      state: "unknown",
      retryNotBefore: null,
      retryReason: null,
      stopReason: "retired",
      errorCoordinatorNotifiedAt: null,
    });
    // A deliberately retired worker is not a recovery the task waits on.
    expect(await healthOf(f)).toEqual(buried);
  });
});

describe("a review dream interrupted by a provider overload on a goal-owned child", () => {
  /**
   * A retry replacement's initial Idle precedes its Continue turn, and a started
   * dream that errored is still owed. The review dream waits
   * for the Continue turn; the renewed dream then gates the goalie notice and
   * assessment readiness.
   */
  it("re-runs the owed dream after the Continue turn, then notifies the goalie and retains its process", async () => {
    const created = await createTestDatabase();
    pglite = created.pglite;
    const db = created.db;
    const goal = await scaffoldTask(db, {
      withWorker: false,
      taskNumber: 1,
      taskSlug: "retry-goal",
      coordinatorState: "idle",
    });
    await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, goal.taskId));
    const child = await scaffoldTask(db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber: 2,
      taskSlug: "retry-child",
      coordinatorState: "working",
    });

    await db
      .update(tasks)
      .set({
        ...(await fixtureCodePin(db, goal.projectId)),
        projectId: goal.projectId,
        goalTaskId: goal.taskId,
        parentTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
        validationEffort: "off",
      })
      .where(eq(tasks.id, child.taskId));
    child.projectId = goal.projectId;
    await seedVerifiedGitCoordinator(db, child);
    // Runtime owner fences join the agent's role to the task's project.
    await db
      .update(agents)
      .set({ roleId: goal.coordinatorRoleId })
      .where(eq(agents.id, child.coordinator.id));
    const { runtimeId } = await createTestRuntime(db, {
      accountId: goal.accountId,
    });
    await db
      .update(runtimes)
      .set({
        status: "connected",
        connectionLeaseAt: new Date(),
        activeConnectionId: TEST_CONNECTION_ID,
        activeConnectionSeq: 0,
        lastUsageProbeAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
    markRuntimeReady(runtimeId, TEST_CONNECTION_ID, 0);
    for (const [agentId, state, incarnation] of [
      [child.coordinator.id, "working", TEST_SPAWN_INCARNATION_ID],
      [goal.coordinator.id, "idle", crypto.randomUUID()],
    ] as const) {
      await db
        .update(agents)
        .set({
          runtimeId,
          state,
          pid: 4242,
          turnIncarnationId: incarnation,
          lastSpawnAt: new Date(Date.now() - 60 * MINUTE_MS),
          sessionId: `sess-${ulid()}-${String(agentId)}`,
        })
        .where(eq(agents.id, agentId));
      await seedAgentLifecycleProjection(db, agentId);
    }
    await db.insert(artifacts).values({
      seq: 21,
      id: ulid(),
      taskId: child.taskId,
      agentId: child.coordinator.id,
      type: "commit",
      title: "child commit",
      refData: {},
      createdAt: new Date(Date.now() - MINUTE_MS),
    });
    const submitted = await seedSubmittedGoalChildResult(db, child.taskId);
    const f: Fixture = { db, s: child, runtimeId, agentId: child.coordinator.id };

    const memoryReviews = async () =>
      (await db.select().from(events).where(eq(events.taskId, child.taskId))).filter(
        (e) =>
          e.eventType === "SystemInput" &&
          e.payload.type === "SystemInput" &&
          e.payload.kind === "memory_review",
      );
    const goalieNotices = () =>
      db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `goal-result-review:${submitted.attempt_id}`));
    // Past the no-CI dwell, so only the coordinator gates decide.

    const quiesce = async () => {
      await flushBackgroundWork();
      await runQuiescenceForTask(db, { taskId: child.taskId });
      await flushBackgroundWork();
    };

    // The coordinator settles in assessment and receives its review dream.
    await currentSignal(f, { newState: "idle" }, 1);
    await quiesce();
    expect(await memoryReviews()).toHaveLength(1);
    expect((await row(f)).dreamingRequestedAt).not.toBeNull();

    // The dream turn starts, then the provider overloads.
    await currentSignal(f, { newState: "working" }, 2);
    await currentSignal(f, OVERLOADED, 2);
    await markerCameDue(f);
    await resumeRetryParkedAgent(db, { agentId: f.agentId });
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(f.agentId),
        spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      }),
      testSignalContext({ runtimeId, signalId: testSignalId(nextSignalSequence++) }),
    );
    await quiesce();
    const lost = await row(f);
    expect(lost.dreamingRequestedAt).toBeNull();
    expect(lost.lastDreamCompletedAt).toBeNull();

    // The replacement spawns, the Continue is sent, and the process reports
    // its initial Idle before the Continue turn starts.
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type === "SpawnAgent") {
        const owner = await row(f);
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentSpawned",
            agentId: String(f.agentId),
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: owner.turnIncarnationId,
            turnEpoch: 0,
            pid: 5252,
            worktreeName: "retry",
            worktreePath: "/tmp/retry",
          }),
          testSignalContext({ runtimeId, signalId: testSignalId(nextSignalSequence++) }),
        );
      }
      return ack;
    });
    try {
      await resumeRetryParkedAgent(db, { agentId: f.agentId });
    } finally {
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    }
    expect(sendInputCalls(f.agentId).at(-1)?.[1]).toMatchObject({ text: "continue" });
    await currentSignal(f, { newState: "starting" }, 0);
    await currentSignal(f, { newState: "idle" }, 0);
    await quiesce();
    expect((await row(f)).state).toBe("idle");
    expect(await memoryReviews()).toHaveLength(1);
    expect(await goalieNotices()).toHaveLength(0);

    // The Continue turn completes; its Idle claims the owed dream again.
    await currentSignal(f, { newState: "working" }, 1);
    await currentSignal(f, { newState: "idle" }, 1);
    await quiesce();
    expect(await memoryReviews()).toHaveLength(2);
    expect((await row(f)).dreamingRequestedAt).not.toBeNull();
    expect(await goalieNotices()).toHaveLength(0);

    // The owed review is delivered, its turn starts from that prompt and
    // completes: the goalie hears about the Result exactly once.
    await dispatchPendingInputsForAgent(db, f.agentId);
    const [review] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.kind, "memory_review"));
    if (!review?.deliveryAttemptId) throw new Error("review prompt was not sent");
    await currentSignal(f, { newState: "working" }, 2, review.deliveryAttemptId);
    await currentSignal(f, { newState: "idle" }, 2);
    await quiesce();
    const dreamed = await row(f);
    expect(dreamed.dreamingRequestedAt).toBeNull();
    expect(dreamed.lastDreamCompletedAt).not.toBeNull();
    expect(await goalieNotices()).toHaveLength(1);

    // The idle assessment retains its process.
    const [releasedTask] = await db.select().from(tasks).where(eq(tasks.id, child.taskId));
    expect(releasedTask?.dormantReleasedAt).toBeNull();
    expect(await goalieNotices()).toHaveLength(1);
  });
});

describe("a lazily started validator", () => {
  it("charges a lazy start without spending the first provider retry slot", async () => {
    const f = await fixture({ withWorker: true, parkedWorker: true, taskStatus: "planning" });
    const validatorId = f.workerId;
    if (validatorId === undefined) throw new Error("validator fixture missing worker");
    await makeWorkerValidator(f.db, f.s.workerRoleId);
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type === "SpawnAgent") {
        const owner = await row(f, validatorId);
        await handleRuntimeSignal(
          identifiedRuntimeSignal({
            type: "AgentSpawned",
            agentId: String(validatorId),
            executionGeneration: owner.executionGeneration,
            spawnIncarnationId: owner.turnIncarnationId,
            turnEpoch: 0,
            pid: 5353,
            worktreeName: "validator",
            worktreePath: "/tmp/validator",
          }),
          testSignalContext({
            runtimeId: f.runtimeId,
            signalId: testSignalId(nextSignalSequence++),
          }),
        );
      }
      return ack;
    });
    await installExactCurrentPlanSnapshot(f.db, {
      planId: ulid(),
      taskId: f.s.taskId,
      content: "Validate this exact Plan.",
    });

    await requestValidation(f.db, { taskId: f.s.taskId, kind: "plan" });
    await flushBackgroundWork();
    await runEffectSweep(f.db, { kinds: ["agent_spawn_request", "runtime_spawn"] });
    await flushBackgroundWork();

    const owners = await f.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.s.taskId),
          inArray(taskEffects.effectKind, ["agent_spawn_request", "runtime_spawn"]),
        ),
      );
    const request = owners.find((owner) => owner.effectKind === "agent_spawn_request");
    const child = owners.find((owner) => owner.effectKind === "runtime_spawn");
    expect(request?.payload).toMatchObject({ restartBudget: "charge" });
    expect(child?.payload).toMatchObject({ restartBudget: "charge" });
    const spawned = await row(f, validatorId);
    expect(spawned.pid).toBe(5353);
    expect(spawned).toMatchObject({ restartAttempts: 0, autoStartCount: 1 });

    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: String(validatorId),
        state: OVERLOADED,
        turnEpoch: 0,
        executionGeneration: spawned.executionGeneration,
        spawnIncarnationId: spawned.turnIncarnationId,
      }),
      testSignalContext({ runtimeId: f.runtimeId, signalId: testSignalId(nextSignalSequence++) }),
    );
    await flushBackgroundWork();
    const errored = await row(f, validatorId);
    expect(errored).toMatchObject({ restartAttempts: 1, autoStartCount: 1 });
    if (!errored.retryNotBefore || !errored.runtimeObservedAt)
      throw new Error("Retry clocks missing");
    expect(errored.retryNotBefore.getTime() - errored.runtimeObservedAt.getTime()).toBe(30_000);
  });
});

describe("Validate on an errored validator", () => {
  /** A planning task whose worker is the validator, errored after its retries. */
  async function erroredValidator(opts: {
    livePid: boolean;
    lastErrorKind: (typeof AGENT_ERROR_KINDS)[number];
    errorType?: string | null;
    retryNotBefore?: Date | null;
  }) {
    const f = await fixture({
      withWorker: true,
      parkedWorker: !opts.livePid,
      taskStatus: "planning",
    });
    const validatorId = f.workerId;
    if (validatorId === undefined) throw new Error("validator fixture missing worker");
    await makeWorkerValidator(f.db, f.s.workerRoleId);
    const planId = ulid();
    await installExactCurrentPlanSnapshot(f.db, {
      planId,
      taskId: f.s.taskId,
      content: "Validate this exact Plan.",
    });
    await f.db
      .update(agents)
      .set({
        state: "errored",
        errorType: opts.errorType ?? opts.lastErrorKind,
        lastErrorKind: opts.lastErrorKind,
        lastErrorMessage: "provider said no",
        restartAttempts: PROVIDER_RETRY_MAX_ATTEMPTS,
        retryNotBefore: opts.retryNotBefore ?? null,
        retryReason: opts.retryNotBefore ? "quota_exceeded" : null,
        ...(opts.livePid ? {} : { turnIncarnationId: TEST_SPAWN_INCARNATION_ID }),
      })
      .where(eq(agents.id, validatorId));
    return { f, validatorId, planId };
  }

  async function validate(
    f: Fixture,
    validatorId: number,
    planId: string,
    opts: { ingress?: "browser" | "mcp_agent"; userId?: string | null } = {},
  ) {
    const coordinator = await row(f, f.s.coordinator.id);
    const validator = await row(f, validatorId);
    const userId = opts.userId === null ? undefined : (opts.userId ?? f.s.userId);
    return requestValidation(f.db, {
      taskId: f.s.taskId,
      kind: "plan",
      commandId: `validate-${ulid()}`,
      ingress: opts.ingress ?? "browser",
      ...(userId === undefined ? {} : { requesterUserId: userId }),
      renderedRequest: {
        target: { kind: "plan", planId },
        coordinator: { id: coordinator.id, executionGeneration: coordinator.executionGeneration },
        validatorRoleId: validator.roleId,
      },
    });
  }

  async function userStarts(f: Fixture, validatorId: number) {
    return f.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, f.s.taskId),
          eq(events.agentId, validatorId),
          eq(events.eventType, "UserRespawnAgent"),
        ),
      );
  }

  async function pass(f: Fixture, validationId: string) {
    const [found] = await f.db.select().from(validations).where(eq(validations.id, validationId));
    if (!found) throw new Error("validation pass missing");
    return found;
  }

  it.each(["browser", "mcp_agent"] as const)(
    "binds a %s request to a fresh instance and leaves the errored validator alone",
    async (ingress) => {
      const { f, validatorId, planId } = await erroredValidator({
        livePid: true,
        lastErrorKind: "overloaded",
      });
      const before = await row(f, validatorId);

      const requested = await validate(
        f,
        validatorId,
        planId,
        ingress === "browser" ? {} : { ingress, userId: null },
      );

      expect(requested.deduped).toBe(false);
      expect(await userStarts(f, validatorId)).toHaveLength(0);
      const bound = await pass(f, requested.validationId);
      expect(bound.validatorAgentId).not.toBe(validatorId);
      const minted = await row(f, bound.validatorAgentId ?? -1);
      expect(minted).toMatchObject({ roleId: before.roleId, taskId: f.s.taskId });
      expect(await row(f, validatorId)).toMatchObject({
        state: "errored",
        executionGeneration: before.executionGeneration,
      });
    },
  );
});

describe("scheduled retry validator authority", () => {
  async function callValidatorTool(
    token: string,
    callId: string,
    name: string,
    args: Record<string, string | boolean>,
  ) {
    const response = await handleMcpRequest(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${token}`,
          "mcp-protocol-version": "2024-11-05",
          "x-unc-mcp-call-id": callId,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      }),
    );
    return response.json() as Promise<{
      result?: { isError?: boolean; content?: { text: string }[] };
      error?: { message: string };
    }>;
  }

  async function validatorToken(
    value: Awaited<ReturnType<typeof validationFixture>>,
    executionGeneration: number,
  ) {
    return signMcpJwt(
      {
        sub: value.validator.wireName,
        task: formatTaskSessionClaimForTest(value.f.s.taskNumber),
        projectId: value.f.s.projectId,
        role: "worker",
        executionGeneration,
      },
      getMcpJwtSecret(),
    );
  }

  async function validationFixture() {
    const f = await fixture({ withWorker: true });
    const validatorId = f.workerId;
    if (validatorId === undefined) throw new Error("validator fixture missing worker");
    await makeWorkerValidator(f.db, f.s.workerRoleId);
    const result = await seedSubmittedResultV2(f.db, f.s.taskId);
    const opened = await openRound(f.db, {
      target: {
        kind: "result",
        taskId: f.s.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      },
      requester: { kind: "system", validatorOwnerTaskId: f.s.taskId },
      passes: [{ roleSlug: "dev", assignment: "Review the submitted result." }],
    });
    const validationId = opened.validations[0]?.validationId;
    const [validator] = await f.db.select().from(agents).where(eq(agents.id, validatorId)).limit(1);
    if (!validationId || !validator) throw new Error("running validation fixture missing");
    // openRound drains the assignment to the live validator; tests count later sends.
    vi.mocked(sendRuntimeCommand).mockClear();
    return { f, validator, validationId, roundId: opened.roundId, result };
  }

  async function exitAndArmRetry(
    value: Pick<Awaited<ReturnType<typeof validationFixture>>, "f" | "validator">,
  ) {
    const current = await row(value.f, value.validator.id);
    if (!current.lastLifecycleEventId || !current.runtimeId || !current.turnIncarnationId) {
      throw new Error("validator process identity missing");
    }
    const runtimeId = current.runtimeId;
    const turnIncarnationId = current.turnIncarnationId;
    await value.f.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: value.f.s.taskId,
        agentId: current.id,
        dedupeKey: `validator-retry-exit:${String(current.id)}:${String(current.executionGeneration)}`,
        previousLifecycleEventId: current.lastLifecycleEventId,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: current.id,
          runtimeId,
          executionGeneration: current.executionGeneration,
          spawnIncarnationId: turnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    await value.f.db
      .update(agents)
      .set({
        retryNotBefore: new Date(Date.now() - MINUTE_MS),
        retryReason: "overloaded",
      })
      .where(eq(agents.id, current.id));
  }

  function validatorSession(
    value: Awaited<ReturnType<typeof validationFixture>>,
    executionGeneration: number,
  ) {
    return buildMcpSession(value.f.s, "worker", {
      agent: {
        id: value.validator.id,
        wireName: value.validator.wireName,
        roleId: value.validator.roleId,
        isValidator: true,
        state: "working",
        runtimeId: value.f.runtimeId,
        executionGeneration,
      },
    });
  }

  it("fails a running validation on a capped scheduled wake without writing a SpawnAgent", async () => {
    const { f, validator, validationId } = await validationFixture();
    const value = { f, validator };
    const current = await row(f, validator.id);
    await f.db
      .update(agents)
      .set({ autoStartCount: AUTO_START_MAX })
      .where(eq(agents.id, validator.id));
    await exitAndArmRetry(value);
    const unrelated = ulid();
    await f.db.insert(pendingAgentInputs).values({
      id: unrelated,
      taskId: f.s.taskId,
      targetAgentId: validator.id,
      kind: "user_chat",
      payload: "Keep this for the next human-authorized start.",
    });
    let sends = 0;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type === "SpawnAgent") sends++;
      return ack;
    });
    await resumeRetryParkedAgent(f.db, { agentId: validator.id });
    await runEffectSweep(f.db, { kinds: ["runtime_wake", "db_repair"] });
    await flushBackgroundWork();
    expect(sends).toBe(0);
    expect(await row(f, validator.id)).toMatchObject({
      executionGeneration: current.executionGeneration + 1,
      autoStartCount: AUTO_START_MAX,
      errorType: "restart_loop",
      state: "errored",
      pid: null,
    });
    const [pass] = await f.db.select().from(validations).where(eq(validations.id, validationId));
    expect(pass).toMatchObject({ status: "errored" });
    expect(
      await f.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, unrelated)),
    ).toMatchObject([{ id: unrelated, dispatchClaimedAt: null }]);
    const notices = await f.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, f.s.taskId), eq(events.eventType, "SystemInput")));
    expect(
      notices.filter(
        (event) => event.payload.type === "SystemInput" && event.payload.kind === "worker_errored",
      ),
    ).toHaveLength(1);
  });

  it("moves the running pass with the replacement generation and leaves queued work for promotion", async () => {
    const value = await validationFixture();
    const oldGeneration = value.validator.executionGeneration;
    const oldSession = validatorSession(value, oldGeneration);
    const oldToken = await validatorToken(value, oldGeneration);
    const oldAuthority = await loadActiveValidatorAuthority(value.f.db, oldSession);
    if (!oldAuthority) throw new Error("old validator authority missing");
    const oldBinding = validatorPassBinding(oldAuthority);

    const [runningPass] = await value.f.db
      .select()
      .from(validations)
      .where(eq(validations.id, value.validationId));
    if (!runningPass) throw new Error("running pass missing");
    const queuedTodoId = ulid();
    const queuedValidationId = ulid();
    await value.f.db.insert(todos).values({
      id: queuedTodoId,
      taskId: value.f.s.taskId,
      seq: 20_001,
      content: "Review after the active pass.",
      kind: "question",
      targetType: "agent",
      targetAgentId: value.validator.id,
    });
    await value.f.db.insert(validations).values({
      id: queuedValidationId,
      projectId: value.f.s.projectId,
      number: runningPass.number + 1,
      taskId: value.f.s.taskId,
      roundId: value.roundId,
      attemptId: value.result.attemptId,
      kind: "result",
      status: "queued",
      validatorAgentId: value.validator.id,
      validatorExecutionGeneration: 0,
      requestedRoleId: value.validator.roleId,
      requestedRoleSlug: "dev",
      isReverification: true,
      purpose: "reverify",
      commandId: `queued-validator-retry:${queuedValidationId}`,
      requesterKind: "system",
      requesterTaskId: value.f.s.taskId,
      assignmentTodoId: queuedTodoId,
    });

    await exitAndArmRetry(value);
    await resumeRetryParkedAgent(value.f.db, { agentId: value.validator.id });

    const replacement = await row(value.f, value.validator.id);
    const nextGeneration = oldGeneration + 1;
    expect(replacement.executionGeneration).toBe(nextGeneration);
    const rebound = await value.f.db
      .select()
      .from(validations)
      .where(eq(validations.id, value.validationId));
    expect(rebound[0]).toMatchObject({
      status: "running",
      validatorExecutionGeneration: nextGeneration,
    });
    const [queued] = await value.f.db
      .select()
      .from(validations)
      .where(eq(validations.id, queuedValidationId));
    expect(queued).toMatchObject({ status: "queued", validatorExecutionGeneration: 0 });
    await expect(
      value.f.db.transaction((tx) => assertValidatorPassBinding(tx, oldBinding)),
    ).rejects.toThrow("stale validator execution generation");

    if (!replacement.lastLifecycleEventId || !replacement.turnIncarnationId) {
      throw new Error("replacement process identity missing");
    }
    await value.f.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: value.f.s.taskId,
        agentId: replacement.id,
        dedupeKey: `validator-retry-start:${String(replacement.id)}:${String(nextGeneration)}`,
        previousLifecycleEventId: replacement.lastLifecycleEventId,
        source: "runtime",
        payload: {
          type: "AgentLifecycleSpawned",
          agentId: replacement.id,
          runtimeId: value.f.runtimeId,
          executionGeneration: nextGeneration,
          spawnIncarnationId: replacement.turnIncarnationId,
          pid: 5252,
          turnEpoch: 0,
        },
      }),
    );
    const newAuthority = await loadActiveValidatorAuthority(
      value.f.db,
      validatorSession(value, nextGeneration),
    );
    expect(newAuthority?.validation.id).toBe(value.validationId);

    const reviewedTaskRef = formatTaskRef(value.f.s.projectSlug, value.f.s.taskNumber);
    for (const name of ["read", "report_finding", "complete_validation"] as const) {
      const args: Record<string, string | boolean> =
        name === "report_finding"
          ? { severity: "MINOR", title: "Stale session", detail: "Must be rejected" }
          : name === "complete_validation"
            ? { summary: "Stale completion" }
            : { ref: reviewedTaskRef };
      const stale = await callValidatorTool(oldToken, `stale-${name}`, name, args);
      expect(stale.result?.isError ?? stale.error !== undefined).toBe(true);
    }

    const newToken = await validatorToken(value, nextGeneration);
    const listed = await callValidatorTool(newToken, "replacement-read", "read", {
      ref: reviewedTaskRef,
    });
    expect(listed.error).toBeUndefined();
    expect(listed.result?.isError).not.toBe(true);
    expect(listed.result?.content?.[0]?.text).toContain(reviewedTaskRef);
    const reported = await callValidatorTool(newToken, "replacement-report", "report_finding", {
      severity: "MINOR",
      title: "Replacement authority",
      detail: "The replacement generation owns this pass.",
    });
    expect(reported.error).toBeUndefined();
    expect(reported.result?.isError).not.toBe(true);
    const completed = await callValidatorTool(
      newToken,
      "replacement-complete",
      "complete_validation",
      { summary: "Replacement review complete" },
    );
    expect(completed.error).toBeUndefined();
    expect(completed.result?.isError).not.toBe(true);
    expect(
      (
        await value.f.db.select().from(validations).where(eq(validations.id, value.validationId))
      )[0],
    ).toMatchObject({
      status: "completed",
      validatorExecutionGeneration: nextGeneration,
      result: "Replacement review complete",
    });
    // The completion promoted the queued pass; a later promoter call finds nothing left.
    expect(await promoteDeferredValidationPasses(value.f.db, value.validator.id)).toMatchObject({
      promoted: [],
    });
    const [promoted] = await value.f.db
      .select()
      .from(validations)
      .where(eq(validations.id, queuedValidationId));
    expect(promoted).toMatchObject({
      status: "running",
      validatorExecutionGeneration: nextGeneration,
    });
  });

  it("keeps a pass terminal when cancellation wins the replacement race", async () => {
    const value = await validationFixture();
    await exitAndArmRetry(value);

    await resumeRetryParkedAgent(value.f.db, {
      agentId: value.validator.id,
      testHooks: {
        afterSelection: async () => {
          await runValidationCancellation(value.f.db, {
            roundId: value.roundId,
            target: {
              kind: "result",
              taskId: value.f.s.taskId,
              resultId: value.result.resultId,
              attemptId: value.result.attemptId,
            },
            policy: "standalone_exact_round",
            reason: "cancelled during retry replacement",
            replay: {
              commandId: `cancel-validator-retry:${value.roundId}`,
              requestHash: "a".repeat(64),
            },
          });
        },
      },
    });

    const cancelledAgent = await row(value.f, value.validator.id);
    const [cancelledPass] = await value.f.db
      .select()
      .from(validations)
      .where(eq(validations.id, value.validationId));
    expect(cancelledAgent).toMatchObject({
      executionGeneration: value.validator.executionGeneration,
      validatorRecycleStopConfirmedAt: null,
    });
    expect(cancelledAgent.validatorRecycleToken).not.toBeNull();
    expect(cancelledPass).toMatchObject({
      status: "cancelled",
      validatorExecutionGeneration: value.validator.executionGeneration,
    });
  });

  async function passOf(value: Awaited<ReturnType<typeof validationFixture>>) {
    const [pass] = await value.f.db
      .select()
      .from(validations)
      .where(eq(validations.id, value.validationId));
    if (!pass) throw new Error("validation pass missing");
    return pass;
  }

  /** The exit the runtime reports after the resume's own stop, plus its follow-up. */
  async function exitAfterRetryStop(value: Awaited<ReturnType<typeof validationFixture>>) {
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(value.validator.id),
        exitCode: 0,
        exitReason: "stopped",
      }),
      testSignalContext({
        runtimeId: value.f.runtimeId,
        signalId: testSignalId(nextSignalSequence++),
        acceptHandshake: () => {
          throw new Error("acceptHandshake should not be called for AgentExited");
        },
      }),
    );
    await flushBackgroundWork();
    const [exited] = await value.f.db
      .select({ id: events.id })
      .from(events)
      .where(
        and(eq(events.agentId, value.validator.id), eq(events.eventType, "AgentLifecycleExited")),
      )
      .orderBy(desc(events.id))
      .limit(1);
    if (!exited) throw new Error("exit lifecycle fact missing");
    await runRuntimeAgentExitFollowup(value.f.db, exited.id, String(value.validator.id));
  }

  it.each([false, true])(
    "non-fenced exit follow-up uses only receipt-time loss (running pass: %s)",
    async (running) => {
      const value = await validationFixture();
      const { f, validator, validationId } = value;
      // Use a terminal pass rather than an errored pass for the empty capture: exit
      // also owns errored pass tails.
      if (!running)
        await f.db
          .update(validations)
          .set({ status: "cancelled", completedAt: new Date() })
          .where(eq(validations.id, validationId));
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(validator.id),
          exitCode: 1,
          signal: null,
          exitReason: "error",
        }),
        testSignalContext({ runtimeId: f.runtimeId, signalId: testSignalId(nextSignalSequence++) }),
      );
      const [exited] = await f.db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.agentId, validator.id), eq(events.eventType, "AgentLifecycleExited")))
        .orderBy(desc(events.id))
        .limit(1);
      if (!exited) throw new Error("missing exit fact");
      const capture = async () =>
        (await f.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.s.taskId))).filter(
          (effect) => effect.originKey.startsWith("validator_restart_loss:exit:"),
        );
      const followup = (
        await f.db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.originKey, `lifecycle:${exited.id}`))
      ).find((effect) => effect.effectKind === "db_repair");
      expect(followup?.payload).toMatchObject({ validatorLossCaptured: true });
      const before = await capture();
      if (running)
        expect(before).toMatchObject([
          { payload: { validatorRestartLoss: { mode: "exit", validationIds: [validationId] } } },
        ]);
      else expect(before).toHaveLength(0);
      const held: DeferredPostCommitWork[] = [];
      try {
        await deferredPostCommitWork.run(held, () =>
          requestBrowserAgentRespawn(f.db, {
            taskId: f.s.taskId,
            projectId: f.s.projectId,
            userId: f.s.userId,
            agentId: validator.id,
            commandId: ulid(),
          }),
        );
        expect(held.map(({ label }) => label)).toContain("browser agent respawn");
        const passB = ulid();
        await f.db.insert(validations).values({
          id: passB,
          projectId: f.s.projectId,
          taskId: f.s.taskId,
          number: 20002,
          kind: "result",
          status: "running",
          validatorAgentId: validator.id,
          validatorExecutionGeneration: validator.executionGeneration,
        });
        expect(await row(f, validator.id)).toMatchObject({
          runtimeId: f.runtimeId,
          executionGeneration: validator.executionGeneration,
          turnIncarnationId: validator.turnIncarnationId,
          pid: null,
        });
        await runRuntimeAgentExitFollowup(f.db, exited.id, String(validator.id));
        await runRuntimeAgentExitFollowup(f.db, exited.id, String(validator.id));
        expect(
          (await f.db.select().from(validations).where(eq(validations.id, passB)))[0]?.status,
        ).toBe("running");
        expect((await passOf(value)).status).toBe(running ? "errored" : "cancelled");
        expect((await capture()).map(({ id, payload }) => ({ id, payload }))).toEqual(
          before.map(({ id, payload }) => ({ id, payload })),
        );
      } finally {
        for (const work of held) await work.run(f.db);
        await flushBackgroundWork();
      }
    },
  );

  async function retryReminderFixture() {
    const value = await validationFixture();
    await value.f.db
      .delete(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, value.validator.id));
    await value.f.db
      .update(validations)
      .set({ deliveredAt: new Date() })
      .where(eq(validations.id, value.validationId));
    await signal(value.f, OVERLOADED, value.validator.id);
    await markerCameDue(value.f, value.validator.id);
    await resumeRetryParkedAgent(value.f.db, { agentId: value.validator.id });
    await exitAfterRetryStop(value);
    vi.mocked(sendRuntimeCommand).mockClear();
    return value;
  }

  async function retryInputOf(value: Awaited<ReturnType<typeof validationFixture>>) {
    const [input] = await value.f.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, value.f.s.taskId),
          eq(taskEffects.agentId, String(value.validator.id)),
          eq(taskEffects.effectKind, "runtime_input"),
        ),
      );
    if (!input) throw new Error("retry continuation missing");
    return input;
  }

  async function todoNudges(value: Awaited<ReturnType<typeof validationFixture>>) {
    const rows = await value.f.db
      .select({ payload: events.payload })
      .from(events)
      .where(and(eq(events.agentId, value.validator.id), eq(events.eventType, "SystemInput")));
    return rows.filter(
      ({ payload }) => payload.type === "SystemInput" && payload.kind === "incomplete_todos_nudge",
    );
  }

  it.each(["pending", "leased", "ambiguous", "succeeded"] as const)(
    "keeps a %s retry continuation ahead of the validator's initial Idle reminder",
    async (inputState) => {
      const value = await retryReminderFixture();
      const f = { ...value.f, agentId: value.validator.id };
      const before = await row(f);
      let checked = false;
      const checkInitialIdle = async () => {
        const input = await retryInputOf(value);
        expect(input.state).toBe(inputState);
        if (inputState === "leased") expect(input.attemptState).toBe("dispatched");
        expect(
          await f.db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, f.agentId)),
        ).toHaveLength(0);
        await currentSignal(f, { newState: "idle" }, 0);
        expect(await row(f)).toMatchObject({
          state: "idle",
          runtimeObservedState: "idle",
          runtimeObservedTurnEpoch: 0,
          systemInputCount: before.systemInputCount,
        });
        expect(await todoNudges(value)).toHaveLength(0);
        expect(await passOf(value)).toMatchObject({
          status: "running",
          validatorExecutionGeneration: before.executionGeneration + 1,
        });
        checked = true;
      };

      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        if (args[1].type === "SpawnAgent") {
          const owner = await row(f);
          // A retry gate keeps the continuation pending past Spawned's post-commit release.
          if (inputState === "pending")
            await f.db
              .update(taskEffects)
              .set({ retryNotBefore: new Date(Date.now() + 3_600_000) })
              .where(eq(taskEffects.id, (await retryInputOf(value)).id));
          await handleRuntimeSignal(
            identifiedRuntimeSignal({
              type: "AgentSpawned",
              agentId: String(f.agentId),
              executionGeneration: owner.executionGeneration,
              spawnIncarnationId: owner.turnIncarnationId,
              turnEpoch: 0,
              pid: 5252,
              worktreeName: "retry",
              worktreePath: "/tmp/retry",
            }),
            testSignalContext({
              runtimeId: f.runtimeId,
              signalId: testSignalId(nextSignalSequence++),
            }),
          );
          if (inputState === "pending") {
            await checkInitialIdle();
            const { id } = await retryInputOf(value);
            await rearmEffect(f.db, id, { clearRetryGate: true });
            await runEffectSweep(f.db, { effectIds: [id], kinds: ["runtime_input"] });
          }
        }
        if (args[1].type === "SendInput" && args[1].text === "continue") {
          if (inputState === "leased") await checkInitialIdle();
          if (inputState === "ambiguous") {
            throw new CommandAckLostError({
              runtimeId: f.runtimeId,
              commandId: String(args[4]),
              commandType: "SendInput",
              dispatchedAt: new Date(),
              message: "Retry continuation ACK lost",
            });
          }
        }
        return ack;
      });
      try {
        await resumeRetryParkedAgent(f.db, { agentId: f.agentId });
        if (inputState === "succeeded" || inputState === "ambiguous") await checkInitialIdle();
      } finally {
        vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
      }
      expect(checked).toBe(true);
      expect(sendInputCalls(f.agentId).map(([, command]) => command)).toEqual([
        expect.objectContaining({ type: "SendInput", text: "continue" }),
      ]);

      // A real input turn finishing idle still needs the ordinary todo reminder.
      await currentSignal(f, { newState: "working" }, 1);
      await currentSignal(f, { newState: "idle" }, 1);
      expect(await todoNudges(value)).toHaveLength(1);
      expect((await row(f)).systemInputCount).toBe(before.systemInputCount + 1);
    },
  );

  it.each([
    { label: "dead", changes: { state: "dead" as const } },
    { label: "previous generation", changes: { executionGeneration: 0 } },
    { label: "other incarnation", changes: { spawnIncarnationId: TEST_SPAWN_INCARNATION_ID } },
    { label: "other runtime", changes: { runtimeId: "other-runtime" } },
    { label: "other agent", changes: { agentId: "0", target: "0" } },
    { label: "previous cycle", changes: { originCycle: 0 } },
    { label: "non-retry origin", changes: { originKey: "other_resume:occurrence" } },
  ])("does not let $label continuation evidence suppress a todo reminder", async ({ changes }) => {
    const value = await retryReminderFixture();
    const f = { ...value.f, agentId: value.validator.id };
    await resumeRetryParkedAgent(f.db, { agentId: f.agentId });
    await spawnedReplacement(f);
    const input = await retryInputOf(value);
    expect(input.state).toBe("succeeded");
    await f.db.update(taskEffects).set(changes).where(eq(taskEffects.id, input.id));
    const before = await row(f);
    await currentSignal(f, { newState: "idle" }, 0);
    expect(await todoNudges(value)).toHaveLength(1);
    expect(await row(f)).toMatchObject({
      state: "idle",
      systemInputCount: before.systemInputCount + 1,
    });
  });

  it("keeps the pass across an overload and hands it to the replacement", async () => {
    const value = await validationFixture();
    const oldGeneration = value.validator.executionGeneration;
    // The validator read its assignment before the provider refused the turn.
    await value.f.db
      .delete(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, value.validator.id));
    await value.f.db
      .update(validations)
      .set({ deliveredAt: new Date() })
      .where(eq(validations.id, value.validationId));

    await signal(value.f, OVERLOADED, value.validator.id);

    const parked = await row(value.f, value.validator.id);
    expect(parked).toMatchObject({ state: "errored", retryReason: "overloaded" });
    expect(await passOf(value)).toMatchObject({
      status: "running",
      validatorExecutionGeneration: oldGeneration,
    });

    await markerCameDue(value.f, value.validator.id);
    await resumeRetryParkedAgent(value.f.db, { agentId: value.validator.id });
    expect(sendInputCalls(value.validator.id)).toHaveLength(0);

    await exitAfterRetryStop(value);
    // The resume's own stop is not a loss.
    expect(await passOf(value)).toMatchObject({
      status: "running",
      validatorExecutionGeneration: oldGeneration,
    });
    expect((await row(value.f, value.validator.id)).retryNotBefore).not.toBeNull();

    vi.mocked(sendRuntimeCommand).mockClear();
    await resumeRetryParkedAgent(value.f.db, { agentId: value.validator.id });

    const replacement = await row(value.f, value.validator.id);
    expect(replacement.executionGeneration).toBe(oldGeneration + 1);
    expect(await passOf(value)).toMatchObject({
      status: "running",
      validatorExecutionGeneration: oldGeneration + 1,
    });
    const inputs = sendInputCalls(value.validator.id);
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.[1]).toMatchObject({ type: "SendInput", text: "continue" });
    const [round] = await value.f.db
      .select()
      .from(validationRounds)
      .where(eq(validationRounds.id, value.roundId));
    expect(round?.status).toBe("running");
  });

  it("settles the pass when the error is not one a retry recovers", async () => {
    const value = await validationFixture();

    await signal(
      value.f,
      {
        newState: "errored",
        errorType: "auth_failure",
        providerCode: "unauthorized",
        errorMessage: "Invalid API key.",
      },
      value.validator.id,
    );

    expect((await row(value.f, value.validator.id)).retryNotBefore).toBeNull();
    expect((await passOf(value)).status).not.toBe("running");
  });

  it("settles a kept pass when the resume refuses for good", async () => {
    const value = await validationFixture();
    await signal(value.f, OVERLOADED, value.validator.id);
    expect((await passOf(value)).status).toBe("running");

    await value.f.db
      .update(agents)
      .set({ stopReason: RETIRED_STOP_REASON, intentionalStopAt: new Date() })
      .where(eq(agents.id, value.validator.id));
    await markerCameDue(value.f, value.validator.id);
    await resumeRetryParkedAgent(value.f.db, { agentId: value.validator.id });

    expect((await row(value.f, value.validator.id)).retryNotBefore).toBeNull();
    expect((await passOf(value)).status).not.toBe("running");
  });

  it("leaves a pass the replacement rebound after the loss was read", async () => {
    const value = await validationFixture();
    const oldGeneration = value.validator.executionGeneration;
    await exitAndArmRetry(value);
    const pending = await value.f.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, value.validator.id));
    expect(pending).toHaveLength(1);

    await failRunningValidationsForAgent(
      value.f.db,
      value.validator.id,
      oldGeneration,
      undefined,
      false,
      undefined,
      undefined,
      {
        afterCandidates: () => resumeRetryParkedAgent(value.f.db, { agentId: value.validator.id }),
      },
    );

    expect(await passOf(value)).toMatchObject({
      status: "running",
      validatorExecutionGeneration: oldGeneration + 1,
    });
    // Nothing frames before AgentSpawned commits: the continue waits unsent.
    expect(await retryInputOf(value)).toMatchObject({ state: "pending", dispatchedAt: null });
    vi.mocked(sendRuntimeCommand).mockClear();
    await spawnedReplacement({ ...value.f, agentId: value.validator.id });
    // AgentSpawned drains the durable assignment; the retry effect separately
    // continues the interrupted validation turn.
    expect(sendInputCalls(value.validator.id).map(([, command]) => command)).toEqual([
      expect.objectContaining({ type: "SendInput", text: pending[0]?.payload }),
      expect.objectContaining({ type: "SendInput", text: "continue" }),
    ]);
  });

  it("revives a validator with no running pass without a continue", async () => {
    const value = await validationFixture();
    const oldGeneration = value.validator.executionGeneration;
    // The pass settled before the resume came due.
    await settleRoundIfTerminal(value.f.db, {
      validationId: value.validationId,
      status: "unavailable",
      unavailableCode: "validator_session_lost",
      unavailableReason: "settled before the resume",
    });
    await exitAndArmRetry(value);

    await resumeRetryParkedAgent(value.f.db, { agentId: value.validator.id });

    const revived = await row(value.f, value.validator.id);
    expect(revived.executionGeneration).toBe(oldGeneration + 1);
    expect(revived.retryNotBefore).toBeNull();
    expect(sendInputCalls(value.validator.id)).toHaveLength(0);
    const effects = await value.f.db
      .select({ kind: taskEffects.effectKind })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.target, String(value.validator.id)),
          eq(taskEffects.executionGeneration, oldGeneration + 1),
        ),
      );
    expect(effects.map((effect) => effect.kind)).toEqual(["runtime_wake"]);
  });
});

// ---------------------------------------------------------------------------
// Task-local retry admission
// ---------------------------------------------------------------------------

describe("which parked rows the scan is willing to admit", () => {
  it("admits a due retry for a task-local agent", async () => {
    const f = await fixture();
    const [] = await f.db.select().from(tasks).where(eq(tasks.id, f.s.taskId));
    // Not an accident of the fixture — the case being made.

    await signal(f, OVERLOADED);
    await markerCameDue(f);

    // Retry selection depends on the agent's due marker and task lifecycle.
    expect(await selectedAgentIds(f)).toEqual([f.agentId]);
  });

  it("keeps retry selection scoped when another task shares the account", async () => {
    const f = await fixture();
    await scaffoldTask(f.db, {
      accountId: f.s.accountId,
      userId: f.s.userId,
      withWorker: false,
      taskSlug: `other-${ulid().slice(-8)}`,
      taskNumber: 2,
    });

    // Arm the candidate through the production signal path.
    await signal(f, OVERLOADED);
    await markerCameDue(f);

    expect(await selectedAgentIds(f)).toEqual([f.agentId]);
  });
});

// ---------------------------------------------------------------------------
// The occurrence gate
// ---------------------------------------------------------------------------

describe("a classification that improves mid-failure", () => {
  /**
   * codex has three separate error paths for one turn, and the weak one fires
   * first. Under a bare `errored` state edge the second frame updates
   * `last_error_kind` and arms nothing, leaving the row errored with no marker
   * and nothing in the system that would resume it — which is 554 exactly.
   *
   * There is no Slack assertion here even though the two decisions share one
   * predicate: `armSlackAgentErrorNotice` holds a `policy: retry` kind back
   * until its budget is spent, so an `overloaded` upgrade posts nothing while
   * retries remain. The occurrence discriminator is proved at exhaustion, in
   * `tests/integrations/slack-agent-error-notice.test.ts`.
   */
  it("arms on the upgrade from unknown to overloaded, and only once", async () => {
    const f = await fixture();

    // A legacy free-form token, which is what an older runtime still sends.
    await signal(f, { newState: "errored", errorType: '{"codexErrorInfo":"unclassified"}' });
    const weak = await row(f);
    expect(weak.state).toBe("errored");
    expect(weak.lastErrorKind).toBe("unknown");
    // `unknown` is `user_action`: retrying something we cannot name loops
    // against an unknown cause.
    expect(weak.retryNotBefore).toBeNull();
    expect(weak.restartAttempts).toBe(0);

    // Same failure, better classification, row still errored throughout.
    await signal(f, OVERLOADED);
    const upgraded = await row(f);
    expect(upgraded.state).toBe("errored");
    expect(upgraded.retryReason).toBe("overloaded");
    expect(upgraded.restartAttempts).toBe(1);
    const marker = upgraded.retryNotBefore;
    if (marker === null) throw new Error("expected the upgrade to arm a retry");

    // A third frame repeating the same kind is a repaint or a reconnect. It
    // charges nothing, so a flapping runtime stays bounded by the cap.
    const readTask = async () =>
      (await f.db.select().from(tasks).where(eq(tasks.id, f.s.taskId)))[0];
    const presentation = () =>
      f.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.s.taskId), eq(events.eventType, "AgentStateChanged")));
    const taskBefore = await readTask();
    const eventsBefore = await presentation();
    await signal(f, OVERLOADED, undefined, { rssBytes: 1024 });
    const repeated = await row(f);
    expect(repeated.restartAttempts).toBe(1);
    expect(repeated.retryNotBefore?.getTime()).toBe(marker.getTime());
    expect(repeated.resourceUsage).toEqual({ rssBytes: 1024, cpuPercent: null });
    expect(await presentation()).toEqual(eventsBefore);
    expect((await readTask())?.updatedAt).toEqual(taskBefore?.updatedAt);
  });
});

// ---------------------------------------------------------------------------
// Policy replacement
// ---------------------------------------------------------------------------

describe("a later error replaces the policy the earlier one set", () => {
  /**
   * Every new occurrence writes both retry columns unconditionally — to a value
   * or to NULL. An additive write is the bug: an `overloaded` arms thirty
   * seconds, the still-errored row is upgraded to `auth_failure`, and the stale
   * marker outlives the policy that set it. The scheduler then resumes an error
   * whose policy forbids retry, and the health derivation reports the task
   * healthy forever on the strength of a marker nothing will honour.
   */
  it("clears the marker when the row takes an auth failure", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    expect((await row(f)).retryNotBefore).not.toBeNull();

    await signal(f, { newState: "errored", errorType: "auth_failure", providerCode: "401" });

    const replaced = await row(f);
    expect(replaced.state).toBe("errored");
    expect(replaced.lastErrorKind).toBe("auth_failure");
    expect(replaced.retryNotBefore).toBeNull();
    expect(replaced.retryReason).toBeNull();
    expect(await selectedAgentIds(f, new Date(Date.now() + 60 * MINUTE_MS))).toEqual([]);
    // An additive write would have left the marker here, and the derivation
    // reads a non-null marker as "something is coming" — so the task would
    // report healthy forever on the strength of a retry nobody will honour.
    expect(await healthOf(f)).toEqual({ health: "degraded", attention: ["recovery"] });
  });

  it("clears the marker when a quota wall arrives without a parseable reset", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    expect((await row(f)).retryNotBefore).not.toBeNull();

    // `quotaResetTime` is optional on the wire and the runtime still emits
    // `QuotaExceeded(None)`. Nothing to wait for means nothing armed.
    await signal(f, { newState: "errored", errorType: "quota_exceeded" });

    const replaced = await row(f);
    expect(replaced.lastErrorKind).toBe("quota_exceeded");
    expect(replaced.retryNotBefore).toBeNull();
    expect(replaced.retryReason).toBeNull();
    // Budget untouched: a quota wall is a wait, not a failure.
    expect(replaced.restartAttempts).toBe(1);
    expect(await selectedAgentIds(f, new Date(Date.now() + 60 * MINUTE_MS))).toEqual([]);
    // Nothing armed and nothing to wait for, so a human is the only way out.
    expect(await healthOf(f)).toEqual({ health: "degraded", attention: ["recovery"] });
  });

  it("clears the marker when the repository behind the task is invalidated", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    expect((await row(f)).retryNotBefore).not.toBeNull();

    await f.db
      .update(agents)
      .set({ worktreePath: "/old/execution-worktree" })
      .where(eq(agents.id, f.agentId));
    await invalidateAgentExecutionTargets(f.db, { executionProjectId: f.s.projectId });

    const fenced = await row(f);
    expect(fenced.errorType).toBe("execution_repo_invalidated");
    // A durable fence and a live retry cannot both be true of one row.
    expect(fenced.retryNotBefore).toBeNull();
    expect(fenced.retryReason).toBeNull();
    expect(await selectedAgentIds(f, new Date(Date.now() + 60 * MINUTE_MS))).toEqual([]);
    expect(await healthOf(f)).toEqual({ health: "degraded", attention: ["recovery"] });
  });
});

// ---------------------------------------------------------------------------
// Refused resumes
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// One parse, read three ways
// ---------------------------------------------------------------------------

/**
 * The quota reset instant, on the row and in the event payload, asserted
 * together.
 *
 * `humanizeErrorDetail` decides whether a quota wall is waiting on something or
 * waiting on a person from the presence of the formatted `· resets at …`
 * suffix, whenever its caller has no row to consult. The transcript and the
 * status line are exactly that caller: they render from immutable
 * `events.payload` rows, which carry no retry columns at all.
 *
 * That is a truth claim inferred from display text, and it holds only because
 * ONE parse decides both ends. `signals.ts` parses `quotaResetTime`, arms
 * `retry_not_before` with the result or with nothing, and the same field is
 * persisted into the payload the UI folds read back. Assert either end alone
 * and the copy is free to lie the moment the two drift.
 */
describe("the quota reset instant and lifecycle fact", () => {
  async function latestStateFact(f: Fixture) {
    return (
      await f.db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, f.s.taskId), eq(events.eventType, "AgentLifecycleStateChanged")),
        )
        .orderBy(events.id)
    ).at(-1);
  }

  async function expectLatestErroredStateFact(f: Fixture): Promise<void> {
    const fact = await latestStateFact(f);
    expect(fact).toMatchObject({
      lifecycleSubjectKind: "agent",
      lifecycleAgentId: f.agentId,
    });
    const payload = fact?.payload as { type?: string; state?: string } | undefined;
    expect(payload?.type).toBe("AgentLifecycleStateChanged");
    expect(payload?.state).toBe("errored");
  }

  it("admits a structured OpenCode quota immediately after spawn and arms its reset", async () => {
    const f = await fixture();
    await f.db
      .update(agents)
      .set({
        agentConfig: { type: "opencode", model: "anthropic/claude-sonnet-4" },
        lastSpawnAt: new Date(),
      })
      .where(eq(agents.id, f.agentId));
    const resetAt = new Date(Date.now() + 30 * MINUTE_MS);
    await signal(f, {
      newState: "errored",
      errorType: "quota_exceeded",
      providerCode: "APIError",
      quotaResetTime: resetAt.toISOString(),
    });

    const parked = await row(f);
    expect(parked.retryReason).toBe("quota_exceeded");
    expect(parked.retryNotBefore?.getTime()).toBe(resetAt.getTime());

    expect((await resolveTaskState(f.db, f.s.taskId))?.mode).toContain("quota_paused");
    await expectLatestErroredStateFact(f);
  });

  it("arms nothing and carries no suffix, together, when there is no reset", async () => {
    const f = await fixture();
    // A codex usage cap whose "try again at" time did not parse reaches us as
    // `QuotaExceeded(None)`. The handler deliberately arms nothing, and the
    // payload has nothing to format.
    await signal(f, { newState: "errored", errorType: "quota_exceeded" });

    const parked = await row(f);
    expect(parked.retryNotBefore).toBeNull();
    expect(parked.retryReason).toBeNull();

    await expectLatestErroredStateFact(f);
  });

  it("parks an out-of-credits agent errored with nothing armed", async () => {
    // opencode's HTTP 402: the account balance cannot pay for the request. It
    // has no reset, so the row stays errored for a human to add credits.
    const f = await fixture();
    await signal(f, {
      newState: "errored",
      errorType: "insufficient_credits",
      providerCode: "APIError",
      errorMessage: "This request requires more credits, or fewer max_tokens.",
    });

    const parked = await row(f);
    expect(parked.state).toBe("errored");
    expect(parked.lastErrorKind).toBe("insufficient_credits");
    expect(parked.retryNotBefore).toBeNull();
    expect(parked.retryReason).toBeNull();

    await expectLatestErroredStateFact(f);
  });

  it("parks a policy refusal errored with nothing armed and keeps the provider message", async () => {
    // codex `cyberPolicy`: a retry sends the same content and gets the same
    // refusal, so the row waits for a human.
    const f = await fixture();
    await signal(f, {
      newState: "errored",
      errorType: "policy_refusal",
      providerCode: "cyberPolicy",
      errorMessage: "This request has been flagged for potentially high-risk cyber activity.",
    });

    const parked = await row(f);
    expect(parked.state).toBe("errored");
    expect(parked.lastErrorKind).toBe("policy_refusal");
    expect(parked.lastErrorProviderCode).toBe("cyberPolicy");
    expect(parked.lastErrorMessage).toBe(
      "This request has been flagged for potentially high-risk cyber activity.",
    );
    expect(parked.retryNotBefore).toBeNull();
    expect(parked.retryReason).toBeNull();

    await expectLatestErroredStateFact(f);
  });

  it("parks an unanswered permission prompt errored with nothing armed and keeps its summary", async () => {
    // The runtime's turn-stall watchdog found a prompt it does not answer. A
    // retry re-prompts a CLI that is still holding it, so a human answers it.
    const f = await fixture();
    await signal(f, {
      newState: "errored",
      errorType: "permission_prompt",
      providerCode: "turn_stalled",
      errorMessage: "Bash command: Compound command contains cd with write operation",
    });

    const parked = await row(f);
    expect(parked.state).toBe("errored");
    expect(parked.lastErrorKind).toBe("permission_prompt");
    expect(parked.lastErrorProviderCode).toBe("turn_stalled");
    expect(parked.lastErrorMessage).toBe(
      "Bash command: Compound command contains cd with write operation",
    );
    expect(parked.retryNotBefore).toBeNull();
    expect(parked.retryReason).toBeNull();

    await expectLatestErroredStateFact(f);
  });

  it("fills the reset time in when a second frame of the same cap supplies it", async () => {
    // A quota halt can be reported before its reset time is known. The CLI's
    // rate-limit modal proves the cap but never names the window; the session
    // log names it a moment later, as a second frame of the same kind.
    //
    // `isNewErrorOccurrence` is right to refuse a second arming for one error —
    // that gate is what stops a weak first frame from arming nothing and a
    // strong second one from charging another budget slot. But refusing the
    // reset time along with it left the row errored with nothing to bring it
    // back, which is the precise failure this marker exists to prevent.
    const f = await fixture();
    await f.db
      .update(agents)
      .set({
        agentConfig: { type: "opencode", model: "anthropic/claude-sonnet-4" },
        lastSpawnAt: new Date(),
      })
      .where(eq(agents.id, f.agentId));
    await signal(f, { newState: "errored", errorType: "quota_exceeded", providerCode: "APIError" });

    const beforeEnrichment = await row(f);
    expect(beforeEnrichment.retryNotBefore).toBeNull();
    const chargedAttempts = beforeEnrichment.restartAttempts;

    const resetAt = new Date(Date.now() + 30 * MINUTE_MS);
    await signal(f, {
      newState: "errored",
      errorType: "quota_exceeded",
      providerCode: "APIError",
      quotaResetTime: resetAt.toISOString(),
    });

    const enriched = await row(f);
    expect(enriched.retryNotBefore?.getTime()).toBe(resetAt.getTime());
    expect(enriched.retryReason).toBe("quota_exceeded");
    // A fill, not a second occurrence: the budget is untouched.
    expect(enriched.restartAttempts).toBe(chargedAttempts);
    await signal(f, {
      newState: "errored",
      errorType: "quota_exceeded",
      providerCode: "APIError",
      quotaResetTime: resetAt.toISOString(),
    });
    expect((await row(f)).retryNotBefore?.getTime()).toBe(resetAt.getTime());
    expect((await row(f)).restartAttempts).toBe(chargedAttempts);
  });

  it("re-arms on the later reset when a second cap lands on an armed one", async () => {
    // A weekly cap on top of a session cap names a later reset. Resuming on
    // the session deadline would wake the agent into the weekly cap.
    const f = await fixture();
    const resetAt = new Date(Date.now() + 30 * MINUTE_MS);
    await signal(f, {
      newState: "errored",
      errorType: "quota_exceeded",
      quotaResetTime: resetAt.toISOString(),
    });
    const armed = await row(f);
    expect(armed.retryNotBefore?.getTime()).toBe(resetAt.getTime());

    const weeklyResetAt = new Date(Date.now() + 24 * 60 * MINUTE_MS);
    await signal(f, {
      newState: "errored",
      errorType: "quota_exceeded",
      quotaResetTime: weeklyResetAt.toISOString(),
    });

    const rearmed = await row(f);
    expect(rearmed.retryNotBefore?.getTime()).toBe(weeklyResetAt.getTime());
    expect(rearmed.retryReason).toBe("quota_exceeded");
    expect(rearmed.restartAttempts).toBe(armed.restartAttempts);
  });

  it("arms nothing and carries no suffix when the reset is unparseable", async () => {
    const f = await fixture();
    await f.db
      .update(agents)
      .set({
        agentConfig: { type: "opencode", model: "anthropic/claude-sonnet-4" },
        lastSpawnAt: new Date(),
      })
      .where(eq(agents.id, f.agentId));
    // `quotaResetTime` is a bare string on the wire, so a runtime can send
    // something `new Date()` rejects. Both ends have to fall the same way.
    await signal(f, {
      newState: "errored",
      errorType: "quota_exceeded",
      providerCode: "APIError",
      quotaResetTime: "whenever we feel like it",
    });

    expect((await row(f)).retryNotBefore).toBeNull();
    expect(await healthOf(f)).toEqual({ health: "degraded", attention: ["recovery"] });
    await expectLatestErroredStateFact(f);
  });
});

describe("what a refused resume does with the marker", () => {
  /**
   * A permanent refusal has to drop the marker. Leaving it armed has the pass
   * re-select the same row every tick and refuse it again forever, while the
   * health derivation keeps calling the task healthy on the strength of a
   * marker that will never fire. Nobody is ever told.
   *
   * A transient refusal has to keep it, for the mirror-image reason.
   */
  it("drops the marker when the repository fence forbids the resume", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);
    await f.db
      .update(agents)
      .set({ errorType: "execution_repo_invalidated" })
      .where(eq(agents.id, f.agentId));

    await resumeRetryParkedAgent(f.db, { agentId: f.agentId });

    expect(sendInputCalls(f.agentId)).toHaveLength(0);
    const refused = await row(f);
    expect(refused.state).toBe("errored");
    expect(refused.retryNotBefore).toBeNull();
    expect(refused.retryReason).toBeNull();
    expect(await selectedAgentIds(f)).toEqual([]);
    // Dropping the marker is not tidying up: it is the act that makes the row
    // visible. Leave it armed and the pass re-selects and re-refuses forever
    // while the task reports healthy.
    expect(await healthOf(f)).toEqual({ health: "degraded", attention: ["recovery"] });
  });

  it("drops the marker for an agent that has been retired", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);
    await f.db
      .update(agents)
      .set({ stopReason: RETIRED_STOP_REASON, intentionalStopAt: new Date() })
      .where(eq(agents.id, f.agentId));

    await resumeRetryParkedAgent(f.db, { agentId: f.agentId });

    expect(sendInputCalls(f.agentId)).toHaveLength(0);
    const refused = await row(f);
    expect(refused.retryNotBefore).toBeNull();
    expect(refused.retryReason).toBeNull();
    expect(await healthOf(f)).toEqual({ health: "degraded", attention: ["recovery"] });
  });

  it("keeps the marker when the refusal is only a disconnected runtime", async () => {
    const f = await fixture();
    await signal(f, OVERLOADED);
    await markerCameDue(f);

    vi.mocked(isRuntimeConnected).mockReturnValue(false);
    await resumeRetryParkedAgent(f.db, { agentId: f.agentId });

    const kept = await row(f);
    expect(kept.retryNotBefore).not.toBeNull();
    expect(kept.retryReason).toBe("overloaded");
    // Still armed, so still healthy. Reporting a transient disconnect as
    // degraded would train people to ignore the badge.
    expect(await healthOf(f)).toEqual({ health: "healthy", attention: [] });
  });
});

// ---------------------------------------------------------------------------
// The UI wire
// ---------------------------------------------------------------------------

describe("what a state signal puts on the UI wire", () => {
  /**
   * The seam whose absence made a regression silent for days.
   *
   * Runtime state evidence is journaled as an `AgentLifecycleStateChanged`
   * fact, and `/ws/ui` drops every lifecycle payload by design. When the handler
   * stopped ALSO writing the ordinary UI row, the chat's agent status line and
   * its elapsed counter went permanently blank and not one test failed: every
   * unit test in that area builds wire objects literally, and the e2e specs seed
   * rows through an injection route that bypasses this handler entirely.
   *
   * So assert the two together — the fact is journaled AND the presentation row
   * exists in a shape the fold that renders the status line accepts.
   */
  it("writes a foldable AgentStateChanged beside the lifecycle fact", async () => {
    const f = await fixture();
    await signal(f, { newState: "working" });

    const rows = await f.db.select().from(events).where(eq(events.agentId, f.agentId));
    expect(rows.filter((r) => r.payload.type === "AgentLifecycleStateChanged")).not.toHaveLength(0);

    const wire = rows
      .filter((r) => r.eventType === "AgentStateChanged")
      .flatMap((r) => uiEventWireFromRowOrNull(r) ?? []);
    expect(wire).toHaveLength(1);
    expect(wire[0]?.source).toBe("runtime");

    // What the transcript footer reads. `since` is the anchor the elapsed
    // counter measures from, and a `working` frame carrying no activity still
    // has to produce one — the agent IS working, we just cannot name what it is
    // doing, and that is most of a turn.
    const activity = latestWorkingActivityFromUiEvents(wire, f.agentId);
    expect(activity).not.toBeNull();
    expect(activity?.since).toBeTruthy();
    expect((await row(f)).state).toBe("working");
  });

  it("carries a policy refusal's provider message to the status line and the transcript", async () => {
    // codex `cyberPolicy`. The message is persisted in the raw signal payload,
    // and the UI wire keeps it so the policy-refusal copy can quote it.
    const f = await fixture();
    const message = "This request has been flagged for potentially high-risk cyber activity.";
    await signal(f, {
      newState: "errored",
      errorType: "policy_refusal",
      providerCode: "cyberPolicy",
      errorMessage: message,
    });

    const rows = await f.db.select().from(events).where(eq(events.agentId, f.agentId));
    const wire = rows
      .filter((r) => r.eventType === "AgentStateChanged")
      .flatMap((r) => uiEventWireFromRowOrNull(r) ?? []);
    const errored = wire.at(-1);
    expect(errored?.payload).toMatchObject({
      type: "AgentStateChanged",
      newState: "errored",
      errorType: "policy_refusal",
      errorMessage: message,
    });

    expect(latestErrorDetailFromUiEvents(wire)).toEqual({
      detail: "policy_refusal",
      providerMessage: message,
    });
    const row = errored ? mapUiEventWireToTranscriptEvent(errored) : null;
    expect((row as { message?: string } | null)?.message).toContain(`"${message}"`);
  });

  /** The errored UI rows the transcript renders for the coordinator. */
  async function erroredUiRows(f: Fixture) {
    const rows = await f.db
      .select()
      .from(events)
      .where(and(eq(events.agentId, f.agentId), eq(events.eventType, "AgentStateChanged")));
    return rows.filter(
      (r) => r.payload.type === "AgentStateChanged" && r.payload.state.newState === "errored",
    );
  }

  it("adds no row for the same error re-sent with its delivery id, and settles the delivery", async () => {
    const f = await fixture();
    const deliveryAttemptId = crypto.randomUUID();
    const inputId = crypto.randomUUID();
    await f.db.insert(pendingAgentInputs).values({
      id: inputId,
      taskId: f.s.taskId,
      targetAgentId: f.agentId,
      kind: "review_notice",
      payload: "Check the boundary",
      dispatchClaimedAt: new Date(),
      deliveryAttemptId,
      sentSpawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
    });

    await currentSignal(f, { newState: "errored", errorType: "auth_failure" }, 1);
    await currentSignal(
      f,
      { newState: "errored", errorType: "auth_failure" },
      1,
      deliveryAttemptId,
    );

    expect(await erroredUiRows(f)).toHaveLength(1);
    expect(
      await f.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId)),
    ).toHaveLength(0);
    expect(await row(f)).toMatchObject({ state: "errored", lastErrorKind: "auth_failure" });
  });

  it.each<[string, Record<string, string>[], number[]]>([
    [
      "the same error in a later turn",
      [
        { newState: "errored", errorType: "network" },
        { newState: "errored", errorType: "network" },
      ],
      [1, 2],
    ],
    [
      "the same error after the agent worked again",
      [
        { newState: "errored", errorType: "network" },
        { newState: "working" },
        { newState: "errored", errorType: "network" },
      ],
      [1, 1, 1],
    ],
    [
      "a different error in the same turn",
      [
        { newState: "errored", errorType: "network" },
        { newState: "errored", errorType: "context_exhausted" },
      ],
      [1, 1],
    ],
  ])("adds a row for %s", async (_label, frames, epochs) => {
    const f = await fixture();
    for (const [index, state] of frames.entries())
      await currentSignal(f, state, epochs[index] ?? 1);
    expect(await erroredUiRows(f)).toHaveLength(2);
  });

  it.each([
    ["the error the process still holds adds no row", "auth_failure", undefined, 1],
    ["the error it still holds in the same turn adds no row", "auth_failure", 1, 1],
    ["the same error in a later turn adds one", "auth_failure", 2, 2],
    ["a kind that changed while the socket was down adds one", "context_exhausted", undefined, 2],
  ])("after a disconnect, %s", async (_label, reconnectKind, turnEpoch, rows) => {
    const f = await fixture();
    await currentSignal(f, { newState: "errored", errorType: "auth_failure" }, 1);
    await socketLost(f);
    expect((await row(f)).state).toBe("unknown");
    await reconnectWith(f, [
      {
        agentId: String(f.agentId),
        state: "errored",
        pid: 4242,
        worktreePath: "/w",
        errorType: reconnectKind,
        ...(turnEpoch === undefined ? {} : { turnEpoch }),
      },
    ]);
    expect(await row(f)).toMatchObject({ state: "errored", lastErrorKind: reconnectKind });
    expect(await erroredUiRows(f)).toHaveLength(rows);
  });
});

// ---------------------------------------------------------------------------
// AgentExited
// ---------------------------------------------------------------------------

describe("what an exit does with an armed marker", () => {
  /**
   * A WORKER throughout, deliberately. A coordinator exiting drives the
   * `AgentExited` failure cascade and closes the task, which puts the row
   * outside every resume predicate for a reason that has nothing to do with
   * the marker. The reconnect fence being tested here only has meaning on a
   * task that is still open.
   */
  async function workerFixture(): Promise<Fixture & { workerId: number }> {
    const f = await fixture({ withWorker: true });
    const workerId = f.workerId;
    if (workerId === undefined) throw new Error("worker fixture missing");
    return { ...f, workerId };
  }

  async function exit(f: Fixture, agentId: number) {
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(agentId),
        exitCode: 1,
      }),
      testSignalContext({
        runtimeId: f.runtimeId,
        signalId: testSignalId(nextSignalSequence++),
        acceptHandshake: () => {
          throw new Error("acceptHandshake should not be called for AgentExited");
        },
      }),
    );
    await flushBackgroundWork();
  }

  function spawnCommandsFor(agentId: number) {
    return vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(
        ([, command]) =>
          (command as { type?: string; agentId?: string }).type === "SpawnAgent" &&
          (command as { agentId?: string }).agentId === String(agentId),
      );
  }

  it("drops a non-quota marker, which belonged to a process that is now gone", async () => {
    const f = await workerFixture();
    await signal(f, OVERLOADED, f.workerId);
    expect((await row(f, f.workerId)).retryReason).toBe("overloaded");

    await exit(f, f.workerId);

    const exited = await row(f, f.workerId);
    expect(exited.pid).toBeNull();
    // Thirty seconds of backoff belonged to a process that no longer exists.
    // Keeping it would have the resume pass send `continue` into nothing.
    expect(exited.retryNotBefore).toBeNull();
    expect(exited.retryReason).toBeNull();
  });

  /**
   * The quota arm is NOT symmetric, and writing the unconditional-clear
   * assertion here would lock in a reconnect-fence regression.
   *
   * `resumeInterruptedAgents` excludes an `unknown` agent while its marker is
   * unexpired, and that exclusion IS the reconnect fence. Clear the marker on
   * exit and a quota-parked worker whose process happened to die becomes
   * eligible on the very next reconnect and is sent straight back at a provider
   * that is still saying no.
   */
  it.each([
    { name: "an explicit quota park", reason: "quota_exceeded" as const },
    // Armed before `retry_reason` existed. Quota by definition — nothing else
    // could set that column then.
    { name: "a legacy reason-NULL park", reason: null },
  ])("preserves $name across the exit", async ({ reason }) => {
    const f = await workerFixture();
    const resetAt = new Date(Date.now() + 30 * MINUTE_MS);
    await f.db
      .update(agents)
      .set({ state: "errored", retryNotBefore: resetAt, retryReason: reason })
      .where(eq(agents.id, f.workerId));

    await exit(f, f.workerId);

    const exited = await row(f, f.workerId);
    expect(exited.state).toBe("unknown");
    expect(exited.pid).toBeNull();
    expect(exited.retryNotBefore?.getTime()).toBe(resetAt.getTime());
    expect(exited.retryReason).toBe(reason);

    // And the fence still holds: reconnect auto-resume stands down.
    vi.mocked(sendRuntimeCommand).mockClear();
    await resumeInterruptedAgents(f.db, { runtimeId: f.runtimeId });
    expect((await row(f, f.workerId)).state).toBe("unknown");
    expect(spawnCommandsFor(f.workerId)).toHaveLength(0);
  });

  it("lets the retry scheduler replace the agent once the quota window passes", async () => {
    const f = await workerFixture();
    await f.db
      .update(agents)
      .set({
        state: "errored",
        retryNotBefore: new Date(Date.now() - MINUTE_MS),
        retryReason: "quota_exceeded",
      })
      .where(eq(agents.id, f.workerId));
    await exit(f, f.workerId);
    expect((await row(f, f.workerId)).retryNotBefore).not.toBeNull();
    expect(await selectedAgentIds(f)).toContain(f.workerId);
    const exitedAgent = await row(f, f.workerId);
    const [terminal] = exitedAgent.lastLifecycleEventId
      ? await f.db.select().from(events).where(eq(events.id, exitedAgent.lastLifecycleEventId))
      : [];
    expect(terminal).toMatchObject({ eventType: "AgentLifecycleExited" });

    vi.mocked(sendRuntimeCommand).mockClear();
    await resumeRetryParkedAgent(f.db, { agentId: f.workerId });

    // The preserved marker is a fence with an expiry, not a tombstone. If this
    // goes red the row is stranded rather than merely held.
    expect((await row(f, f.workerId)).state).toBe("unknown");
    expect(spawnCommandsFor(f.workerId)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// The runtime restarts while the backoff is still running
// ---------------------------------------------------------------------------

/**
 * The strand this section exists for.
 *
 * An `overloaded` failure arms thirty seconds. Five seconds later the runtime
 * process dies and comes back with an empty `ActiveAgents` snapshot. The close
 * parks the row `unknown`; the reconnect's `resumeInterruptedAgents` refuses it
 * because the marker is still in the future; and after the marker comes due
 * nothing looks again — the retry scan reads `state = 'errored'`, and
 * `ActiveAgents` is sent once per WS connection, so reconnect auto-resume does
 * not run a second time.
 *
 * The row then sits `unknown` forever behind a marker nobody will honour, and
 * health reads `healthy` the whole time because `erroredWithoutRetry` is
 * `errored`-only. That is the 554 silent stall, reached through a different
 * door.
 */
describe("what a socket close does with an armed marker", () => {
  /**
   * A WORKER, for the same reason the exit section uses one: the reconnect
   * fence under test only has meaning on a task that is still open, and a
   * coordinator is the one agent whose absence the resume path will not
   * unilaterally fill.
   */
  async function workerFixture(): Promise<Fixture & { workerId: number }> {
    const f = await fixture({ withWorker: true });
    const workerId = f.workerId;
    if (workerId === undefined) throw new Error("worker fixture missing");
    return { ...f, workerId };
  }

  /**
   * Both call shapes, because both are real. `connection.ts` closes with
   * durable authority; `shutdown.ts` closes without it and takes the raw-update
   * branch. A fix applied to one branch only is a fix for half the deployments.
   */
  async function close(f: Fixture, fenced: boolean) {
    await handleRuntimeSocketClosed(
      f.runtimeId,
      fenced ? sessionAuthority(f.runtimeId, TEST_CONNECTION_ID, 0) : undefined,
    );
    await flushBackgroundWork();
  }

  /**
   * The runtime comes back. This is what makes the sequence a restart rather
   * than an outage, and it is the step that matters: the reconnect's
   * `ActiveAgents` is the only thing that ever calls `resumeInterruptedAgents`,
   * and it arrives once. Same connection identity, because the mocked
   * `authorityForRuntime` speaks for `TEST_CONNECTION_ID` and this section is
   * about the marker, not about session takeover.
   */
  async function reconnect(f: Fixture) {
    await f.db
      .update(runtimes)
      .set({
        status: "connected",
        connectionLeaseAt: new Date(),
        activeConnectionId: TEST_CONNECTION_ID,
        activeConnectionSeq: 0,
      })
      .where(eq(runtimes.id, f.runtimeId));
    // A reconciled handshake restores both durable presence and local send readiness.
    markRuntimeReady(f.runtimeId, TEST_CONNECTION_ID, 0);
  }

  function spawnCommandsFor(agentId: number) {
    return vi
      .mocked(sendRuntimeCommand)
      .mock.calls.filter(
        ([, command]) =>
          (command as { type?: string; agentId?: string }).type === "SpawnAgent" &&
          (command as { agentId?: string }).agentId === String(agentId),
      );
  }

  it.each([
    { name: "with durable authority", fenced: true },
    { name: "on the unfenced shutdown path", fenced: false },
  ])(
    "drops a non-quota marker $name and lets the reconnect respawn the agent",
    async ({ fenced }) => {
      const f = await workerFixture();
      await signal(f, OVERLOADED, f.workerId);
      const armed = await row(f, f.workerId);
      expect(armed.state).toBe("errored");
      expect(armed.retryReason).toBe("overloaded");
      expect(armed.retryNotBefore).not.toBeNull();

      await close(f, fenced);

      const parked = await row(f, f.workerId);
      expect(parked.state).toBe("unknown");
      expect(parked.pid).toBeNull();
      // Thirty seconds of backoff armed a `continue` into a process that no
      // longer exists. Holding it excludes the row from the only owner that
      // can still recover it.
      expect(parked.retryNotBefore).toBeNull();
      expect(parked.retryReason).toBeNull();

      // Neither scan owns a parked row with a live marker, so prove the one
      // that does own a cleared one actually takes it — this is the reconnect,
      // still inside the original thirty seconds.
      expect(await selectedAgentIds(f)).not.toContain(f.workerId);
      expect(localReadySessions().some((session) => session.runtimeId === f.runtimeId)).toBe(
        !fenced,
      );
      await reconnect(f);
      expect(localReadySessions().some((session) => session.runtimeId === f.runtimeId)).toBe(true);
      vi.mocked(sendRuntimeCommand).mockClear();
      await resumeInterruptedAgents(f.db, { runtimeId: f.runtimeId });

      // Runtime process evidence, not command acceptance, owns the live state.
      expect((await row(f, f.workerId)).state).toBe("unknown");
      expect(spawnCommandsFor(f.workerId)).toHaveLength(1);
    },
  );

  /**
   * A tripped loop breaker survives the close the way it survives `AgentExited`:
   * `errored` with its marker, so the reconnect cannot revive it and the row
   * does not read as a stopped agent. Only a user action lifts it.
   */
  it.each([
    { name: "with durable authority", fenced: true },
    { name: "on the unfenced shutdown path", fenced: false },
  ])("keeps a tripped loop breaker errored $name", async ({ fenced }) => {
    const f = await workerFixture();
    await f.db
      .update(agents)
      .set({ state: "errored", errorType: "nudge_loop" })
      .where(eq(agents.id, f.workerId));

    await close(f, fenced);

    const parked = await row(f, f.workerId);
    expect(parked.state).toBe("errored");
    expect(parked.errorType).toBe("nudge_loop");
    expect(parked.pid).toBeNull();

    await reconnect(f);
    vi.mocked(sendRuntimeCommand).mockClear();
    await resumeInterruptedAgents(f.db, { runtimeId: f.runtimeId });
    expect(spawnCommandsFor(f.workerId)).toHaveLength(0);
    expect((await row(f, f.workerId)).state).toBe("errored");
  });

  /**
   * The quota arm is NOT symmetric, exactly as on the exit path. The unexpired
   * marker IS the reconnect fence. Writing an unconditional-clear assertion
   * here would lock in a regression somebody already fixed once.
   */
  it.each([
    { name: "an explicit quota park", reason: "quota_exceeded" as const },
    { name: "a legacy reason-NULL park", reason: null },
  ])("preserves $name across the close", async ({ reason }) => {
    const f = await workerFixture();
    const resetAt = new Date(Date.now() + 30 * MINUTE_MS);
    await f.db
      .update(agents)
      .set({ state: "errored", retryNotBefore: resetAt, retryReason: reason })
      .where(eq(agents.id, f.workerId));

    await close(f, true);

    const parked = await row(f, f.workerId);
    expect(parked.state).toBe("unknown");
    expect(parked.pid).toBeNull();
    expect(parked.retryNotBefore?.getTime()).toBe(resetAt.getTime());
    expect(parked.retryReason).toBe(reason);

    await reconnect(f);
    vi.mocked(sendRuntimeCommand).mockClear();
    await resumeInterruptedAgents(f.db, { runtimeId: f.runtimeId });
    expect((await row(f, f.workerId)).state).toBe("unknown");
    expect(spawnCommandsFor(f.workerId)).toHaveLength(0);
  });

  it("waits for exact exit evidence after a socket close", async () => {
    const f = await workerFixture();
    await f.db
      .update(agents)
      .set({
        state: "errored",
        retryNotBefore: new Date(Date.now() - MINUTE_MS),
        retryReason: "quota_exceeded",
      })
      .where(eq(agents.id, f.workerId));

    await close(f, true);
    expect((await row(f, f.workerId)).retryNotBefore).not.toBeNull();

    await reconnect(f);
    vi.mocked(sendRuntimeCommand).mockClear();
    await resumeInterruptedAgents(f.db, { runtimeId: f.runtimeId });
    await resumeRetryParkedAgent(f.db, { agentId: f.workerId });

    expect((await row(f, f.workerId)).state).toBe("unknown");
    expect(spawnCommandsFor(f.workerId)).toHaveLength(0);
  });

  /**
   * The close alone proves nothing, but the reconnect's snapshot does: a
   * process the runtime no longer lists is gone, and the retry pass may
   * replace it.
   */
  async function dueQuotaParkAcrossReconnect(
    f: Fixture & { workerId: number },
    snapshot: Parameters<typeof activeAgentsSignal>[0],
  ) {
    await f.db
      .update(agents)
      .set({
        state: "errored",
        retryNotBefore: new Date(Date.now() - MINUTE_MS),
        retryReason: "quota_exceeded",
      })
      .where(eq(agents.id, f.workerId));
    await close(f, true);
    await reconnect(f);
    await handleRuntimeSignal(
      activeAgentsSignal(snapshot),
      testSignalContext({ runtimeId: f.runtimeId, signalId: testSignalId(nextSignalSequence++) }),
    );
    await flushBackgroundWork();
    vi.mocked(sendRuntimeCommand).mockClear();
    await resumeRetryParkedAgent(f.db, { agentId: f.workerId });
  }

  it("replaces a due quota park once the reconnect snapshot no longer lists it", async () => {
    const f = await workerFixture();
    await dueQuotaParkAcrossReconnect(f, []);

    expect(spawnCommandsFor(f.workerId)).toHaveLength(1);
    const replaced = await row(f, f.workerId);
    expect(replaced).toMatchObject({ executionGeneration: 1, autoStartCount: 1 });
    await resumeRetryParkedAgent(f.db, { agentId: f.workerId });
    expect(spawnCommandsFor(f.workerId)).toHaveLength(1);
    expect((await row(f, f.workerId)).autoStartCount).toBe(1);
    expect(replaced.turnIncarnationId).not.toBe(TEST_SPAWN_INCARNATION_ID);
    expect(replaced.retryNotBefore).toBeNull();
    expect(replaced.retryReason).toBeNull();
  });

  it("does not replace a due quota park the reconnect snapshot still lists", async () => {
    const f = await workerFixture();
    await dueQuotaParkAcrossReconnect(f, [
      { agentId: String(f.workerId), state: "errored", pid: 4242, worktreePath: "/w" },
    ]);

    expect(spawnCommandsFor(f.workerId)).toHaveLength(0);
    expect((await row(f, f.workerId)).executionGeneration).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// What the coordinator hears
// ---------------------------------------------------------------------------

function acceptedSpawnCallsFor(agentId: number) {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(
      ([, command]) => command.type === "SpawnAgent" && command.agentId === String(agentId),
    );
}

describe("the coordinator's worker-error notice", () => {
  async function workerFixture(): Promise<Fixture & { workerId: number }> {
    const f = await fixture({ withWorker: true });
    const workerId = f.workerId;
    if (workerId === undefined) throw new Error("worker fixture missing");
    return { ...f, workerId };
  }

  async function workerErrorNotices(f: Fixture) {
    return f.db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, f.agentId),
          eq(pendingAgentInputs.kind, "worker_errored"),
        ),
      );
  }

  it("stays quiet while a retry is armed", async () => {
    const f = await workerFixture();
    await signal(f, OVERLOADED, f.workerId);
    expect((await row(f, f.workerId)).retryReason).toBe("overloaded");
    expect(await workerErrorNotices(f)).toHaveLength(0);
  });

  it.each([false, true])(
    "fences and notifies once on provider exhaustion (prior notice reservation: %s)",
    async (reserved) => {
      const f = await workerFixture();
      await signal(f, OVERLOADED, f.workerId);
      await signal(f, { newState: "errored", errorType: "network" }, f.workerId);
      await signal(f, { newState: "errored", errorType: "rate_limited" }, f.workerId);
      await signal(f, OVERLOADED, f.workerId);
      await signal(f, { newState: "errored", errorType: "network" }, f.workerId);
      expect((await row(f, f.workerId)).retryNotBefore).not.toBeNull();
      expect(await workerErrorNotices(f)).toHaveLength(0);

      const previousNoticeIds = new Set<string>();
      if (reserved) {
        await signal(
          f,
          { newState: "errored", errorType: '{"codexErrorInfo":"unclassified"}' },
          f.workerId,
        );
        const reported = await row(f, f.workerId);
        expect(reported).toMatchObject({
          lastErrorKind: "unknown",
          restartAttempts: PROVIDER_RETRY_MAX_ATTEMPTS,
        });
        expect(reported.errorCoordinatorNotifiedAt).toBeInstanceOf(Date);
        const earlier = await workerErrorNotices(f);
        expect(earlier).toHaveLength(1);
        for (const notice of earlier) previousNoticeIds.add(notice.id);
      }
      await signal(f, { newState: "errored", errorType: "rate_limited" }, f.workerId);
      expect(await row(f, f.workerId)).toMatchObject({
        state: "errored",
        pid: 4242,
        errorType: "restart_loop",
        retryNotBefore: null,
      });
      await signal(f, { newState: "errored", errorType: "rate_limited" }, f.workerId);
      await resumeRetryParkedAgent(f.db, { agentId: f.workerId });
      expect(acceptedSpawnCallsFor(f.workerId)).toHaveLength(0);
      const notices = (await workerErrorNotices(f)).filter(
        (notice) => !previousNoticeIds.has(notice.id),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]?.notificationId).toMatch(/^restart_loop:/);
      expect(notices[0]?.payload).toContain(
        "state → errored: Started too many times without user input.",
      );
      expect(notices[0]?.payload).toContain("use `workers stop`");
    },
  );

  it("notifies on an error no retry recovers", async () => {
    const f = await workerFixture();
    await signal(f, { newState: "errored", errorType: "auth_failure" }, f.workerId);
    expect((await row(f, f.workerId)).retryNotBefore).toBeNull();
    const notices = await workerErrorNotices(f);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.payload).toContain("state → errored: Provider authentication failed.");
  });

  it("tells the coordinator a user restarts an errored validator, not workers stop", async () => {
    const f = await workerFixture();
    await makeWorkerValidator(f.db, f.s.workerRoleId);
    await signal(f, { newState: "errored", errorType: "auth_failure" }, f.workerId);
    const notices = await workerErrorNotices(f);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.payload).toContain(
      "A user Start restarts it; a new validation runs on a fresh instance.",
    );
    expect(notices[0]?.payload).not.toContain("workers stop");
  });
});

// ---------------------------------------------------------------------------
// Coordinator exhaustion fails the task
// ---------------------------------------------------------------------------

describe("a coordinator whose automatic recovery gave up", () => {
  /** Five distinct occurrences spend every backoff slot, ending on `rate_limited`. */
  async function spendProviderRetries(f: Fixture, agentId?: number) {
    for (const errorType of ["overloaded", "network", "overloaded", "network", "rate_limited"])
      await signal(f, { newState: "errored", errorType }, agentId);
    expect(await row(f, agentId)).toMatchObject({
      state: "errored",
      restartAttempts: PROVIDER_RETRY_MAX_ATTEMPTS,
      lastErrorKind: "rate_limited",
    });
    expect((await row(f, agentId)).retryNotBefore).not.toBeNull();
    expect(await exhaustionEffects(f)).toEqual([]);
  }

  async function exhaust(f: Fixture) {
    await spendProviderRetries(f);
    await signal(f, OVERLOADED);
    const armed = await exhaustionEffects(f);
    expect(armed).toHaveLength(1);
    const [effect] = armed;
    if (!effect) throw new Error("exhaustion effect missing");
    return effect;
  }

  async function expectOpenAndDegraded(f: Fixture, phase: "plan" | "execute" = "execute") {
    expect(await closureOf(f)).toEqual({ phase, outcome: null, closureCause: null });
    expect(await taskFailures(f)).toEqual([]);
    expect(await healthOf(f)).toEqual({ health: "degraded", attention: ["recovery"] });
  }

  it("fails a planning task with cause runtime", async () => {
    const f = await fixture({ taskStatus: "planning" });
    await exhaust(f);
    await runExhaustionEffects(f);
    expect(await closureOf(f)).toEqual({
      phase: "closed",
      outcome: "error",
      closureCause: "runtime",
    });
  });

  it("leaves a task in assess open", async () => {
    const f = await fixture({ taskStatus: "review" });
    await spendProviderRetries(f);
    await signal(f, OVERLOADED);
    expect(await row(f)).toMatchObject({ state: "errored", retryNotBefore: null });
    expect(await exhaustionEffects(f)).toEqual([]);
    await runExhaustionEffects(f);
    expect((await closureOf(f))?.phase).toBe("assess");
    expect(await taskFailures(f)).toEqual([]);
  });

  it.each([
    ["a quota park without a reset time", { newState: "errored", errorType: "quota_exceeded" }],
  ])("keeps the task open on %s after the budget is spent", async (_label, fault) => {
    const f = await fixture();
    await spendProviderRetries(f);
    await signal(f, fault);
    expect(await row(f)).toMatchObject({ state: "errored", retryNotBefore: null });
    expect(await exhaustionEffects(f)).toEqual([]);
    await runExhaustionEffects(f);
    await expectOpenAndDegraded(f);
  });

  it("keeps the task open when a worker's retries are spent", async () => {
    const f = await fixture({ withWorker: true });
    const workerId = f.workerId;
    if (workerId === undefined) throw new Error("worker fixture missing");
    await spendProviderRetries(f, workerId);
    await signal(f, OVERLOADED, workerId);
    expect(await row(f, workerId)).toMatchObject({ state: "errored", retryNotBefore: null });
    expect(await exhaustionEffects(f)).toEqual([]);
    await runExhaustionEffects(f);
    expect((await closureOf(f))?.phase).toBe("execute");
    expect(await taskFailures(f)).toEqual([]);
  });

  it("keeps the first exhaustion close when a later report reclassifies the fenced agent", async () => {
    const f = await fixture();
    await spendProviderRetries(f);
    await signal(f, { newState: "errored", errorType: "network" });
    const [network] = await exhaustionEffects(f);
    if (!network) throw new Error("network exhaustion missing");
    expect(network.payload).toMatchObject({ errorKind: "network", reason: "retries" });
    await signal(f, OVERLOADED);
    expect(await row(f)).toMatchObject({
      errorType: "restart_loop",
      lastErrorKind: "network",
      restartAttempts: PROVIDER_RETRY_MAX_ATTEMPTS,
      retryNotBefore: null,
    });
    expect(await exhaustionEffects(f)).toHaveLength(1);
    await runExhaustionEffects(f, [network.id]);
    expect(await exhaustionEffects(f)).toMatchObject([{ id: network.id, state: "succeeded" }]);
    expect(await closureOf(f)).toEqual({
      phase: "closed",
      outcome: "error",
      closureCause: "runtime",
    });
    expect(await taskFailures(f)).toHaveLength(1);
  });

  it.each(["current", "legacy"] as const)(
    "closes once on a %s provider exhaustion payload",
    async (shape) => {
      const f = await fixture();
      const retries = await exhaust(f);
      expect(await row(f)).toMatchObject({ errorType: "restart_loop", pid: 4242 });
      // Live recovery can't supersede a terminal fence.
      expect(await tryAutoRespawn(f.db, f.agentId)).toMatchObject({ ok: false });
      if (shape === "legacy") {
        // A deploy can inherit the close without a lifetime marker or counter.
        await f.db.update(agents).set({ errorType: null }).where(eq(agents.id, f.agentId));
        const { autoStartCount, ...snapshot } = retries.payload as { autoStartCount?: number };
        expect(autoStartCount).toBe(0);
        await f.db
          .update(taskEffects)
          .set({ payload: { ...snapshot, restartWindowStartedAt: new Date(0).toISOString() } })
          .where(eq(taskEffects.id, retries.id));
      }
      await runExhaustionEffects(f, [retries.id]);
      expect(await closureOf(f)).toEqual({
        phase: "closed",
        outcome: "error",
        closureCause: "runtime",
      });
      expect(await taskFailures(f)).toHaveLength(1);
      expect(await exhaustionEffects(f)).toMatchObject([{ id: retries.id, state: "succeeded" }]);
    },
  );

  it("closes despite automatic recovery racing after the refusal", async () => {
    const f = await fixture();
    await exhaust(f);
    await f.db.update(agents).set({ pid: null }).where(eq(agents.id, f.agentId));
    const agent = await row(f);
    expect(
      await armAgentSpawnRepairInTransaction(f.db, {
        taskId: f.s.taskId,
        agentId: f.agentId,
        executionGeneration: agent.executionGeneration,
        restartBudget: "charge",
        purpose: "runtime_reconnect",
      }),
    ).toBeTruthy();
    await runEffectSweep(f.db, { kinds: ["agent_spawn_request", "runtime_spawn"] });
    expect(acceptedSpawnCallsFor(f.agentId)).toHaveLength(0);
    await runExhaustionEffects(f);
    expect(await closureOf(f)).toEqual({
      phase: "closed",
      outcome: "error",
      closureCause: "runtime",
    });
    expect(await taskFailures(f)).toHaveLength(1);
  });

  it("compensates when a user's Start is admitted before the exhaustion runs", async () => {
    const f = await fixture();
    await exhaust(f);
    await f.db.update(agents).set({ pid: null }).where(eq(agents.id, f.agentId));
    await requestBrowserAgentRespawn(f.db, {
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      agentId: f.agentId,
      commandId: ulid(),
      userId: f.s.userId,
    });
    expect(await row(f)).toMatchObject({ restartAttempts: 0, autoStartCount: 0, errorType: null });
    await runExhaustionEffects(f);
    expect(await exhaustionEffects(f)).toMatchObject([
      {
        state: "dead",
        lastError: "coordinator exhaustion is not current",
      },
    ]);
    expect((await closureOf(f))?.phase).toBe("execute");
    expect(await taskFailures(f)).toEqual([]);
  });

  it("compensates when a user reset lands while the agent stays errored", async () => {
    const f = await fixture();
    const effect = await exhaust(f);
    await resetCounterForUserAction(f.db, f.agentId);
    expect(await row(f)).toMatchObject({ state: "errored", restartAttempts: 0 });
    await runExhaustionEffects(f);
    expect((await exhaustionEffects(f)).find((e) => e.id === effect.id)).toMatchObject({
      state: "dead",
      lastError: "coordinator exhaustion is not current",
    });
    expect((await closureOf(f))?.phase).toBe("execute");
    expect(await taskFailures(f)).toEqual([]);
  });

  it.each([
    ["an auth failure", { newState: "errored", errorType: "auth_failure" }],
    ["a quota wall without a reset time", { newState: "errored", errorType: "quota_exceeded" }],
  ])("retains the terminal fence when %s is reported afterward", async (_label, fault) => {
    const f = await fixture();
    const effect = await exhaust(f);
    await signal(f, fault);
    expect(await row(f)).toMatchObject({ errorType: "restart_loop", lastErrorKind: "overloaded" });
    expect(await exhaustionEffects(f)).toHaveLength(1);
    await runExhaustionEffects(f);
    expect(await exhaustionEffects(f)).toMatchObject([{ id: effect.id, state: "succeeded" }]);
    expect(await closureOf(f)).toEqual({
      phase: "closed",
      outcome: "error",
      closureCause: "runtime",
    });
  });

  it("refuses a forged lease or a mismatched cycle or closure as terminal evidence", async () => {
    const f = await fixture();
    const effect = await exhaust(f);
    const close = (overrides: { leaseToken?: string; cause?: "runtime" | "agent_exit" } = {}) =>
      claimTaskCloseTransition(f.db, f.s.taskId, {
        status: "failed",
        cause: overrides.cause ?? "runtime",
        commandId: `forged:${ulid()}`,
        ingress: "effect_callback",
        actionOwner: { ownerKind: "task", ownerId: null },
        terminalEvidence: {
          kind: "effect_callback",
          effectId: effect.id,
          leaseToken: overrides.leaseToken ?? "lease-1",
        },
      });

    // Pending, so no lease token proves anything.
    await expect(close()).rejects.toThrow("does not match the exact leased");
    const [state] = await f.db
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, f.s.taskId));
    if (!state) throw new Error("task state missing");
    await f.db
      .update(taskEffects)
      .set({
        state: "leased",
        leaseToken: "lease-1",
        leaseExpiresAt: new Date(Date.now() + MINUTE_MS),
        originCycle: state.cycle + 1,
      })
      .where(eq(taskEffects.id, effect.id));
    await expect(close({ leaseToken: "lease-2" })).rejects.toThrow(
      "does not match the exact leased",
    );
    await expect(close()).rejects.toThrow("coordinator exhaustion evidence does not match");
    await f.db
      .update(taskEffects)
      .set({ originCycle: state.cycle })
      .where(eq(taskEffects.id, effect.id));
    await expect(close({ cause: "agent_exit" })).rejects.toThrow(
      "coordinator exhaustion evidence does not match",
    );
    await expectOpenAndDegraded(f);
  });

  it("delivers the closed failed notice with the recovery line to the goalie", async () => {
    const f = await fixture({ goalChild: true });
    const goal = f.goal;
    if (!goal) throw new Error("goal fixture missing");
    await exhaust(f);
    await runExhaustionEffects(f);
    expect((await closureOf(f))?.outcome).toBe("error");
    const closed = (await childStatusEffects(f.db, f.s.taskId)).find(
      (marker) => marker.status === "closed",
    );
    if (!closed) throw new Error("closed status effect missing");
    await runEffectSweep(f.db, { kinds: ["db_repair"], effectIds: [closed.effect.id] });
    const [input] = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, goal.coordinator.id),
          eq(pendingAgentInputs.refId, closed.refId),
        ),
      );
    expect(input?.payload).toMatch(
      /^failed unc:\/\/[^/]+\/task\/2\nRead the child with `read` and recover its branch and worktree, then create a replacement child for the rest or ask_user\.$/,
    );
  });

  it("lets Manual Start revive the failed task", async () => {
    const f = await fixture();
    await exhaust(f);
    await runExhaustionEffects(f);
    expect((await closureOf(f))?.outcome).toBe("error");
    await requestBrowserAgentRespawn(f.db, {
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      agentId: f.agentId,
      commandId: ulid(),
      userId: f.s.userId,
    });
    expect(await closureOf(f)).toEqual({ phase: "execute", outcome: null, closureCause: null });
  });
});

describe("a coordinator error with no automatic recovery", () => {
  const SETTLE_MS = NO_RECOVERY_SETTLE_SECONDS * 1000;

  /** Error attribution works without any optional runtime capabilities. */
  async function attributedFixture(opts: Parameters<typeof fixture>[0] = {}) {
    const f = await fixture(opts);
    await f.db.update(runtimes).set({ capabilities: [] }).where(eq(runtimes.id, f.runtimeId));
    return f;
  }

  async function noRecoveryEffects(f: Fixture) {
    return (await exhaustionEffects(f)).filter(
      (effect) => (effect.payload as { reason?: string }).reason === "no_recovery",
    );
  }

  /** Sweep the closes as of `offsetMs` from now. */
  async function sweepAt(f: Fixture, offsetMs: number) {
    await runEffectSweep(f.db, {
      kinds: ["coordinator_exhaustion_failure"],
      now: new Date(Date.now() + offsetMs),
    });
  }

  async function exit(f: Fixture) {
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(f.agentId),
        exitCode: 1,
        signal: null,
        exitReason: "error",
      }),
      testSignalContext({ runtimeId: f.runtimeId, signalId: testSignalId(nextSignalSequence++) }),
    );
    await flushBackgroundWork();
  }

  /** Dispatch the exit follow-up repair the `AgentExited` receipt queued. */
  async function dispatchExitRepair(f: Fixture) {
    const repairs = (
      await f.db
        .select({ id: taskEffects.id, payload: taskEffects.payload })
        .from(taskEffects)
        .where(and(eq(taskEffects.taskId, f.s.taskId), eq(taskEffects.effectKind, "db_repair")))
    ).filter(
      (effect) =>
        parseRuntimeAgentExitRepairKey((effect.payload as { repairKey: string }).repairKey) !==
        null,
    );
    expect(repairs).toHaveLength(1);
    await runEffectSweep(f.db, { kinds: ["db_repair"], effectIds: repairs.map((r) => r.id) });
    await flushBackgroundWork();
  }

  async function expectOneClosedNotice(f: Fixture) {
    expect(await taskFailures(f)).toHaveLength(1);
    expect(
      (await childStatusEffects(f.db, f.s.taskId)).filter((m) => m.status === "closed"),
    ).toHaveLength(1);
  }

  const closedByRuntime = { phase: "closed", outcome: "error", closureCause: "runtime" };

  async function expectFailedOnce(f: Fixture, kind: string) {
    expect(await closureOf(f)).toEqual(closedByRuntime);
    const failures = await taskFailures(f);
    expect(failures).toHaveLength(1);
    expect(JSON.stringify(failures[0]?.payload)).toContain(
      `coordinator provider error has no automatic recovery (${kind})`,
    );
  }

  async function expectOpen(f: Fixture, phase = "execute") {
    expect((await closureOf(f))?.phase).toBe(phase);
    expect(await taskFailures(f)).toEqual([]);
  }

  const DEFINITIVE = [
    { errorType: "context_exhausted", providerCode: "context_length_exceeded" },
    { errorType: "insufficient_credits", providerCode: "402" },
    { errorType: "policy_refusal", providerCode: "content_policy" },
    { errorType: "unknown", providerCode: "session_rejected" },
  ] as const;

  /** Fixed inside the live session: `/login` in its terminal, or answering the prompt. */
  const LIVE_SESSION = [
    { errorType: "auth_failure", providerCode: "401" },
    { errorType: "permission_prompt", providerCode: "permission" },
  ] as const;

  async function runtimeStops(f: Fixture) {
    return f.db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, f.s.taskId), eq(taskEffects.effectKind, "runtime_stop")));
  }

  /** The coordinator process the terminal attaches to, still the one that errored. */
  async function expectSameLiveProcess(f: Fixture, before: Awaited<ReturnType<typeof row>>) {
    expect(before.pid).not.toBeNull();
    expect(before.turnIncarnationId).not.toBeNull();
    expect(await row(f)).toMatchObject({
      state: "errored",
      runtimeId: before.runtimeId,
      pid: before.pid,
      turnIncarnationId: before.turnIncarnationId,
      executionGeneration: before.executionGeneration,
    });
  }

  it.each(LIVE_SESSION)("keeps the task and the live process on $errorType", async (fault) => {
    const f = await attributedFixture();
    const before = await row(f);
    await signal(f, { newState: "errored", ...fault });
    expect(await noRecoveryEffects(f)).toEqual([]);
    await runEffectSweep(f.db, { kinds: ["coordinator_exhaustion_failure", "runtime_stop"] });
    await expectOpen(f);
    expect(await runtimeStops(f)).toEqual([]);
    await expectSameLiveProcess(f, before);
  });

  it.each(LIVE_SESSION)(
    "compensates a no_recovery close the previous release armed for $errorType",
    async (fault) => {
      const f = await attributedFixture();
      const before = await row(f);
      await signal(f, { newState: "errored", ...fault });
      const errored = await row(f);
      if (errored.lastErrorAt === null) throw new Error("occurrence was not persisted");
      const lastErrorAt = errored.lastErrorAt;
      await f.db.transaction(async (tx) => {
        const [state] = await tx
          .select({ cycle: taskStates.cycle })
          .from(taskStates)
          .where(eq(taskStates.taskId, f.s.taskId));
        if (!state) throw new Error("task state missing");
        await armOriginKeyEffects(
          tx,
          {
            taskId: f.s.taskId,
            originKey: stableTaskEffectOriginKey("coordinator_no_recovery", `legacy:${ulid()}`),
            originCycle: state.cycle,
          },
          preallocateEffectIntents([
            {
              kind: "coordinator_exhaustion_failure",
              target: f.s.taskId,
              payload: {
                agentId: errored.id,
                executionGeneration: errored.executionGeneration,
                reason: "no_recovery",
                errorKind: fault.errorType,
                providerCode: fault.providerCode,
                lastErrorAt: lastErrorAt.toISOString(),
              },
            },
          ]),
        );
      });
      await sweepAt(f, 0);
      expect(await noRecoveryEffects(f)).toMatchObject([
        { state: "dead", lastError: "coordinator exhaustion is not current" },
      ]);
      await expectOpen(f);
      expect(await runtimeStops(f)).toEqual([]);
      await expectSameLiveProcess(f, before);
    },
  );

  it.each(DEFINITIVE)("fails a running task on $errorType at the next sweep", async (fault) => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", ...fault });
    const [effect] = await noRecoveryEffects(f);
    expect(effect?.delaySeconds).toBe(0);
    expect(effect?.payload).toMatchObject({
      reason: "no_recovery",
      errorKind: fault.errorType,
      providerCode: fault.providerCode,
    });
    await sweepAt(f, 0);
    await expectFailedOnce(f, fault.errorType);
  });

  it.each(["planning", "review"] as const)(
    "fails a %s task on a definitive kind",
    async (taskStatus) => {
      const f = await attributedFixture({ taskStatus });
      await signal(f, { newState: "errored", errorType: "context_exhausted" });
      await sweepAt(f, 0);
      await expectFailedOnce(f, "context_exhausted");
    },
  );

  it("arms nothing for a worker, a quota park or a retryable kind", async () => {
    const f = await attributedFixture({ withWorker: true });
    await signal(f, { newState: "errored", errorType: "context_exhausted" }, f.workerId);
    await signal(f, { newState: "errored", errorType: "quota_exceeded" });
    await signal(f, OVERLOADED);
    expect(await noRecoveryEffects(f)).toEqual([]);
    await sweepAt(f, SETTLE_MS + MINUTE_MS);
    await expectOpen(f);
  });

  it.each(["input_delivery_unconfirmed", "turn_stalled", "startup_stalled", "api_error"])(
    "waits out the settle for unknown/%s",
    async (providerCode) => {
      const f = await attributedFixture();
      await signal(f, { newState: "errored", errorType: "unknown", providerCode });
      const [effect] = await noRecoveryEffects(f);
      expect(effect?.delaySeconds).toBe(NO_RECOVERY_SETTLE_SECONDS);
      await sweepAt(f, SETTLE_MS - 5_000);
      await expectOpen(f);
      expect((await noRecoveryEffects(f))[0]?.state).toBe("pending");
      await sweepAt(f, SETTLE_MS + 5_000);
      await expectFailedOnce(f, "unknown");
    },
  );

  it("stays open when the coordinator recovers before the settle ends", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    expect((await row(f)).lastErrorAt).not.toBeNull();
    await signal(f, { newState: "working" });
    expect((await row(f)).lastErrorAt).toBeNull();
    await sweepAt(f, SETTLE_MS + 5_000);
    await expectOpen(f);
    expect((await noRecoveryEffects(f))[0]).toMatchObject({
      state: "dead",
      lastError: "coordinator exhaustion is not current",
    });
  });

  it.each([OVERLOADED, { newState: "errored", errorType: "quota_exceeded" }])(
    "stays open when the error is reclassified as $errorType before the settle ends",
    async (upgrade) => {
      const f = await attributedFixture();
      await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
      await signal(f, upgrade);
      if (upgrade.errorType === "overloaded") expect((await row(f)).retryNotBefore).not.toBeNull();
      await sweepAt(f, SETTLE_MS + 5_000);
      await expectOpen(f);
    },
  );

  it("starts a new occurrence when the provider code changes, and none on a replay", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "turn_stalled" });
    const first = (await row(f)).lastErrorAt;
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "turn_stalled" });
    expect((await row(f)).lastErrorAt).toEqual(first);
    expect(await noRecoveryEffects(f)).toHaveLength(1);

    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    const second = (await row(f)).lastErrorAt;
    expect(second?.getTime()).toBeGreaterThan(first?.getTime() ?? Infinity);
    const effects = await noRecoveryEffects(f);
    expect(effects).toHaveLength(2);
    const current = effects.find(
      (effect) => (effect.payload as { lastErrorAt: string }).lastErrorAt === second?.toISOString(),
    );
    expect(current?.availableAt.getTime()).toBeGreaterThanOrEqual(
      (second?.getTime() ?? 0) + SETTLE_MS - 1_000,
    );

    await sweepAt(f, SETTLE_MS + 5_000);
    await expectFailedOnce(f, "unknown");
    const settled = await noRecoveryEffects(f);
    expect(settled.find((effect) => effect.id === current?.id)?.state).toBe("succeeded");
    expect(settled.find((effect) => effect.id !== current?.id)?.state).toBe("dead");
  });

  it("closes on the next sweep when a provisional unknown turns definitive", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    await signal(f, {
      newState: "errored",
      errorType: "unknown",
      providerCode: "session_rejected",
    });
    await sweepAt(f, 0);
    await expectFailedOnce(f, "unknown");
  });

  it("closes a second occurrence through its own effect", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    await signal(f, { newState: "working" });
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    const second = (await row(f)).lastErrorAt?.toISOString();
    await sweepAt(f, SETTLE_MS + 5_000);
    await expectFailedOnce(f, "unknown");
    const closer = (await noRecoveryEffects(f)).find((effect) => effect.state === "succeeded");
    expect((closer?.payload as { lastErrorAt: string }).lastErrorAt).toBe(second);
  });

  it("closes an assess task after the coordinator exited and its runtime went away", async () => {
    const f = await attributedFixture({ taskStatus: "review" });
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    await exit(f);
    await dispatchExitRepair(f);
    await expectOpen(f, "assess");
    expect(await row(f)).toMatchObject({ pid: null, processUnconfirmedAt: null });
    expect((await row(f)).lastErrorAt).not.toBeNull();
    await f.db
      .update(runtimes)
      .set({ status: "disconnected", activeConnectionId: null })
      .where(eq(runtimes.id, f.runtimeId));
    await sweepAt(f, SETTLE_MS + 5_000);
    await expectFailedOnce(f, "unknown");
  });

  it.each([
    {
      name: "a definitive kind",
      fault: { errorType: "context_exhausted", providerCode: "context_length_exceeded" },
      offset: 0,
    },
    {
      name: "a provisional unknown",
      fault: { errorType: "unknown", providerCode: "api_error" },
      offset: SETTLE_MS + 5_000,
    },
  ])(
    "closes once around an unexpected exit in either dispatch order, for $name",
    async ({ fault, offset }) => {
      // No-recovery close first: the exit repair then meets a closed task.
      const first = await attributedFixture({ goalChild: true });
      await signal(first, { newState: "errored", ...fault });
      await sweepAt(first, offset);
      await exit(first);
      await dispatchExitRepair(first);
      expect(await closureOf(first)).toEqual(closedByRuntime);
      await expectOneClosedNotice(first);
      await destroyTestDatabase(pglite);

      // Exit repair first: an errored row with no process fence exits as
      // `unknown`, so the coordinator-loss cascade closes the task and the
      // deferred no-recovery close noops on it.
      const second = await attributedFixture({ goalChild: true });
      await signal(second, { newState: "errored", ...fault });
      await exit(second);
      await dispatchExitRepair(second);
      expect(await closureOf(second)).toEqual({
        phase: "closed",
        outcome: "error",
        closureCause: "agent_exit",
      });
      await sweepAt(second, offset);
      expect((await closureOf(second))?.closureCause).toBe("agent_exit");
      await expectOneClosedNotice(second);
    },
  );

  it("waits through a socket loss and closes once a late reconnect confirms the process gone", async () => {
    const f = await attributedFixture({ taskStatus: "review" });
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    const occurrence = (await row(f)).lastErrorAt;
    await socketLost(f);
    expect((await row(f)).processUnconfirmedAt).not.toBeNull();
    await sweepAt(f, SETTLE_MS + 5_000);
    await expectOpen(f, "assess");

    // A day later the runtime comes back without the process.
    await f.db
      .update(agents)
      .set({ processUnconfirmedAt: new Date(Date.now() - 25 * 60 * MINUTE_MS) })
      .where(eq(agents.id, f.agentId));
    await reconnectWith(f, []);
    expect(await row(f)).toMatchObject({ processUnconfirmedAt: null, lastErrorAt: occurrence });
    const rearmed = (await noRecoveryEffects(f)).filter((effect) => effect.state === "pending");
    expect(rearmed).toHaveLength(1);
    await sweepAt(f, SETTLE_MS + 5_000);
    await expectFailedOnce(f, "unknown");
  });

  /** A present errored snapshot entry for the coordinator. */
  function erroredEntry(
    f: Fixture,
    error: { errorType: string; providerCode?: string; quotaResetTime?: string },
  ): Parameters<typeof activeAgentsSignal>[0] {
    return [
      {
        agentId: String(f.agentId),
        state: "errored" as const,
        pid: 4242,
        worktreePath: "/w",
        ...error,
      },
    ];
  }

  it("applies a kind that changed while the socket was down", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    await socketLost(f);
    await reconnectWith(
      f,
      erroredEntry(f, { errorType: "overloaded", providerCode: "serverOverloaded" }),
    );
    expect(await row(f)).toMatchObject({
      state: "errored",
      lastErrorKind: "overloaded",
      lastErrorProviderCode: "serverOverloaded",
      retryReason: "overloaded",
      restartAttempts: 1,
    });
    expect((await row(f)).retryNotBefore).not.toBeNull();
    await sweepAt(f, SETTLE_MS + 5_000);
    await expectOpen(f);
  });

  it("fences retry exhaustion first observed in the reconnect snapshot and emits one worker notice", async () => {
    const f = await attributedFixture({ withWorker: true });
    const workerId = f.workerId;
    if (workerId === undefined) throw new Error("worker missing");
    await f.db
      .update(agents)
      .set({
        restartAttempts: PROVIDER_RETRY_MAX_ATTEMPTS,
        autoStartCount: AUTO_START_MAX - 1,
      })
      .where(eq(agents.id, workerId));
    const snapshot = [
      {
        agentId: String(f.agentId),
        state: "working" as const,
        pid: 4242,
        worktreePath: "/coordinator",
      },
      {
        agentId: String(workerId),
        state: "errored" as const,
        pid: 4242,
        worktreePath: "/worker",
        errorType: "overloaded" as const,
        providerCode: "serverOverloaded",
      },
    ];
    await socketLost(f);
    await reconnectWith(f, snapshot);
    expect(await row(f, workerId)).toMatchObject({
      state: "errored",
      pid: 4242,
      errorType: "restart_loop",
      lastErrorKind: "overloaded",
      autoStartCount: AUTO_START_MAX - 1,
      restartAttempts: PROVIDER_RETRY_MAX_ATTEMPTS,
    });
    await signal(f, OVERLOADED, workerId);
    const notices = await f.db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, f.agentId),
          eq(pendingAgentInputs.kind, "worker_errored"),
        ),
      );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.notificationId).toMatch(/^restart_loop:/);
    expect(acceptedSpawnCallsFor(workerId)).toHaveLength(0);
  });

  it("arms the quota reset a reconnect reports", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    const resetAt = new Date(Date.now() + 60 * MINUTE_MS);
    resetAt.setMilliseconds(0);
    await reconnectWith(
      f,
      erroredEntry(f, {
        errorType: "quota_exceeded",
        providerCode: "quota_live",
        quotaResetTime: resetAt.toISOString(),
      }),
    );
    expect(await row(f)).toMatchObject({
      lastErrorKind: "quota_exceeded",
      retryNotBefore: resetAt,
      retryReason: "quota_exceeded",
    });
  });

  it("arms nothing new when a reconnect reports the stored error", async () => {
    const f = await attributedFixture();
    await signal(f, OVERLOADED);
    const before = await row(f);
    expect(before.restartAttempts).toBe(1);
    await reconnectWith(
      f,
      erroredEntry(f, { errorType: "overloaded", providerCode: "serverOverloaded" }),
    );
    expect(await row(f)).toMatchObject({
      restartAttempts: 1,
      retryNotBefore: before.retryNotBefore,
      lastErrorAt: before.lastErrorAt,
    });
  });

  it("fails the task on a definitive kind a reconnect reports for a working coordinator", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "working" });
    await reconnectWith(
      f,
      erroredEntry(f, { errorType: "context_exhausted", providerCode: "context_length_exceeded" }),
    );
    expect(await row(f)).toMatchObject({ lastErrorKind: "context_exhausted" });
    const [effect] = await noRecoveryEffects(f);
    expect(effect?.delaySeconds ?? 0).toBe(0);
    await sweepAt(f, 0);
    await expectFailedOnce(f, "context_exhausted");
  });

  it("stays open when the reconnect reports the coordinator present and working", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    await socketLost(f);
    await reconnectWith(f, [
      { agentId: String(f.agentId), state: "working", pid: 4242, worktreePath: "/w" },
    ]);
    expect((await row(f)).lastErrorAt).toBeNull();
    await sweepAt(f, SETTLE_MS + 5_000);
    await expectOpen(f);
  });

  it.each([
    {
      name: "an intentional stop",
      fence: (f: Fixture) =>
        f.db
          .update(agents)
          .set({ intentionalStopAt: new Date(), stopReason: "stop" })
          .where(eq(agents.id, f.agentId)),
    },
    {
      name: "a new execution generation",
      fence: (f: Fixture) =>
        f.db.update(agents).set({ executionGeneration: 1 }).where(eq(agents.id, f.agentId)),
    },
    {
      name: "a user's Start",
      fence: (f: Fixture) =>
        requestBrowserAgentRespawn(f.db, {
          projectId: f.s.projectId,
          taskId: f.s.taskId,
          agentId: f.agentId,
          commandId: ulid(),
          userId: f.s.userId,
        }),
    },
  ])("stays open after $name", async ({ fence }) => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    await exit(f);
    await fence(f);
    await sweepAt(f, SETTLE_MS + 5_000);
    expect((await closureOf(f))?.outcome).toBeNull();
    expect(await taskFailures(f)).toEqual([]);
  });

  it("clears the occurrence when a user's Start adopts a pending automatic spawn request", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    await exit(f);
    const agent = await row(f);
    expect(
      await armAgentSpawnRepairInTransaction(f.db, {
        taskId: f.s.taskId,
        agentId: f.agentId,
        executionGeneration: agent.executionGeneration,
        restartBudget: "charge",
      }),
    ).toBeTruthy();
    expect((await row(f)).lastErrorAt).not.toBeNull();
    await requestBrowserAgentRespawn(f.db, {
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      agentId: f.agentId,
      commandId: ulid(),
      userId: f.s.userId,
    });
    expect((await row(f)).lastErrorAt).toBeNull();
    await sweepAt(f, SETTLE_MS + 5_000);
    expect(await taskFailures(f)).toEqual([]);
  });

  it("keeps a later occurrence when the admitted Start's spawn is dispatched again", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    await exit(f);
    await requestBrowserAgentRespawn(f.db, {
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      agentId: f.agentId,
      commandId: ulid(),
      userId: f.s.userId,
    });
    expect((await row(f)).lastErrorAt).toBeNull();
    // The answered occurrence is gone; the next one is the replacement's own.
    const generation = (await row(f)).executionGeneration;
    const later = new Date();
    await f.db
      .update(agents)
      .set({
        state: "errored",
        lastErrorKind: "context_exhausted",
        lastErrorProviderCode: "context_length_exceeded",
        lastErrorAt: later,
      })
      .where(eq(agents.id, f.agentId));
    await dispatchManualAgentSpawn(f.db, {
      taskId: f.s.taskId,
      agentId: f.agentId,
      executionGeneration: generation,
    });
    expect((await row(f)).lastErrorAt).toEqual(later);
  });

  it("closes on a replacement's error while the admitted Start's dispatch tail is still pending", async () => {
    const f = await attributedFixture();
    await signal(f, { newState: "errored", errorType: "unknown", providerCode: "api_error" });
    await exit(f);
    // Hold the Start's post-commit tail until the replacement has failed.
    const { promise: held, resolve: release } = Promise.withResolvers<undefined>();
    const original = spawnRepairModule.dispatchManualAgentSpawnEffect;
    const tail = vi
      .spyOn(spawnRepairModule, "dispatchManualAgentSpawnEffect")
      .mockImplementation(async (...args) => {
        await held;
        await original(...args);
      });
    await requestBrowserAgentRespawn(f.db, {
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      agentId: f.agentId,
      commandId: ulid(),
      userId: f.s.userId,
    });
    const spawnRequests = () =>
      f.db
        .select({ id: taskEffects.id, state: taskEffects.state })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.s.taskId),
            eq(taskEffects.effectKind, "agent_spawn_request"),
          ),
        );
    const [admitted] = await spawnRequests();
    if (!admitted) throw new Error("admitted spawn request missing");
    // The scheduler finished that owner first: the replacement is running.
    await f.db
      .update(taskEffects)
      .set({ state: "succeeded" })
      .where(eq(taskEffects.id, admitted.id));
    await f.db
      .update(agents)
      .set({ state: "working", pid: 4242, processUnconfirmedAt: null })
      .where(eq(agents.id, f.agentId));
    // The replacement fails for good before the tail runs.
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentStateChanged",
        agentId: String(f.agentId),
        state: {
          newState: "errored",
          errorType: "context_exhausted",
          providerCode: "context_length_exceeded",
        },
      }),
      testSignalContext({ runtimeId: f.runtimeId, signalId: testSignalId(nextSignalSequence++) }),
    );
    release(undefined);
    await flushBackgroundWork();
    const dispatched = tail.mock.calls.map((call) => call[2]);
    tail.mockRestore();
    expect(dispatched).toEqual([admitted.id]);
    expect(await spawnRequests()).toEqual([{ id: admitted.id, state: "succeeded" }]);
    await sweepAt(f, 0);
    await expectFailedOnce(f, "context_exhausted");
  });

  it("settles the Result and its review in assess, and Manual Start opens a new cycle", async () => {
    const f = await attributedFixture({ taskStatus: "review", withWorker: true });
    await makeWorkerValidator(f.db, f.s.workerRoleId);
    const result = await seedSubmittedResultV2(f.db, f.s.taskId);
    const opened = await openRound(f.db, {
      target: {
        kind: "result",
        taskId: f.s.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      },
      requester: { kind: "system", validatorOwnerTaskId: f.s.taskId },
      passes: [{ roleSlug: "dev", assignment: "Review the submitted result." }],
    });
    const [before] = await f.db
      .select({ cycle: taskStates.cycle })
      .from(taskStates)
      .where(eq(taskStates.taskId, f.s.taskId));

    await signal(f, { newState: "errored", errorType: "context_exhausted" });
    await sweepAt(f, 0);
    await expectFailedOnce(f, "context_exhausted");
    const [attempt] = await f.db
      .select({ state: resultAttempts.state })
      .from(resultAttempts)
      .where(eq(resultAttempts.id, result.attemptId));
    expect(attempt?.state).not.toBe("submitted");
    const [round] = await f.db
      .select({ status: validationRounds.status })
      .from(validationRounds)
      .where(eq(validationRounds.id, opened.roundId));
    expect(round?.status).not.toBe("running");

    await requestBrowserAgentRespawn(f.db, {
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      agentId: f.agentId,
      commandId: ulid(),
      userId: f.s.userId,
    });
    const [after] = await f.db
      .select({ cycle: taskStates.cycle, phase: taskStates.phase })
      .from(taskStates)
      .where(eq(taskStates.taskId, f.s.taskId));
    expect(after?.phase).not.toBe("closed");
    expect(after?.cycle).toBeGreaterThan(before?.cycle ?? Infinity);
    // The coordinator's process is still up, so Start replaces it: the stop
    // is the admitted owner, and the answered occurrence is cleared now.
    const revived = await row(f);
    expect(revived.lastErrorAt).toBeNull();
  });

  it("tells a goal parent the child closed failed", async () => {
    const f = await attributedFixture({ goalChild: true });
    await signal(f, { newState: "errored", errorType: "policy_refusal" });
    await sweepAt(f, 0);
    const closed = (await childStatusEffects(f.db, f.s.taskId)).filter(
      (marker) => marker.status === "closed",
    );
    expect(closed).toHaveLength(1);
  });
});

describe("provider retry policy", () => {
  it.each(["overloaded", "rate_limited", "network"] as const)(
    "%s uses the exact five-step delay and clamps later attempts",
    (kind) => {
      expect([1, 2, 3, 4, 5, 6].map((attempt) => retryDelayMs(kind, attempt))).toEqual([
        30_000, 120_000, 300_000, 600_000, 900_000, 900_000,
      ]);
    },
  );
  it("caps provider retries at one per slot, separately from crash respawn", () => {
    expect(PROVIDER_RETRY_MAX_ATTEMPTS).toBe(5);
    expect(AUTO_START_MAX).toBe(30);
  });
  it.each(
    AGENT_ERROR_KINDS.filter((kind) => !["overloaded", "rate_limited", "network"].includes(kind)),
  )("%s has no policy backoff", (kind) => {
    expect([1, 2, 3, 4].map((attempt) => retryDelayMs(kind, attempt))).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });
});

describe("runtime processing failure effect", () => {
  async function arm(
    f: Fixture,
    reportedProcesses: ReportedProcessIdentity[] = [],
    cycleOffset = 0,
  ) {
    return f.db.transaction(async (tx) => {
      const prefix = await lockLifecycleTaskPrefixState(tx, f.s.taskId);
      if (!prefix?.state) throw new Error("missing task prefix");
      return armRuntimeProcessingFailure(tx, {
        taskId: f.s.taskId,
        originCycle: prefix.state.cycle + cycleOffset,
        signalId: crypto.randomUUID(),
        code: "task_local_processing_failed",
        stage: "agent_predecessor",
        agentId: f.agentId,
        reportedProcesses,
      });
    });
  }
  async function armAndSweep(f: Fixture, reportedProcesses: ReportedProcessIdentity[] = []) {
    const effect = await arm(f, reportedProcesses);
    if (!effect.armed) throw new Error("failure effect was not armed");
    await runEffectSweep(f.db, {
      kinds: ["runtime_processing_failure"],
      effectIds: [effect.effectId],
    });
    return effect.effectId;
  }
  it.each(["regular", "collab", "manager", "goal", "goal-child"] as const)(
    "closes %s tasks through the scheduler",
    async (kind) => {
      const f = await fixture({ goalChild: kind === "goal-child" });
      if (kind !== "regular" && kind !== "goal-child")
        await updateTaskPolicy(f.db, f.s.taskId, { kind });
      await armAndSweep(f);
      expect(await closureOf(f)).toEqual({
        phase: "closed",
        outcome: "error",
        closureCause: "runtime",
      });
      if (kind === "goal" || kind === "collab") {
        expect(
          await f.db
            .select()
            .from(taskEffects)
            .where(
              and(eq(taskEffects.taskId, f.s.taskId), eq(taskEffects.effectKind, "goal_cascade")),
            ),
        ).toHaveLength(1);
      }
      if (kind === "goal-child") {
        expect(
          (await childStatusEffects(f.db, f.s.taskId)).some((notice) => notice.status === "closed"),
        ).toBe(true);
      }
    },
  );
  it("deduplicates normal stops, succeeds on its own replay, and permits Manual Start", async () => {
    const f = await fixture({ withWorker: true });
    const owners = await f.db.select().from(agents).where(eq(agents.taskId, f.s.taskId));
    const reports = owners.map((owner) => {
      if (!owner.runtimeId || !owner.turnIncarnationId) throw new Error("missing owner identity");
      return {
        agentId: owner.id,
        runtimeId: owner.runtimeId,
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId: owner.turnIncarnationId,
      };
    });
    const effect = await arm(f, reports);
    if (!effect.armed) throw new Error("failure effect was not armed");
    const [leased] = await claimEffects(f.db, {
      kinds: ["runtime_processing_failure"],
      effectIds: [effect.effectId],
      limit: 1,
    });
    if (!leased) throw new Error("failed to claim effect");
    expect(await handleRuntimeProcessingFailure(leased, { db: f.db })).toEqual({
      outcome: "succeeded",
    });
    expect(await handleRuntimeProcessingFailure(leased, { db: f.db })).toEqual({
      outcome: "succeeded",
    });
    const stops = await f.db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, f.s.taskId), eq(taskEffects.effectKind, "runtime_stop")));
    expect(stops.map((stop) => stop.target).sort()).toEqual(
      owners.map((owner) => String(owner.id)).sort(),
    );
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(f.agentId),
        exitCode: 0,
        signal: null,
        exitReason: "stopped",
      }),
      testSignalContext({ runtimeId: f.runtimeId, signalId: testSignalId(nextSignalSequence++) }),
    );
    await flushBackgroundWork();
    expect((await row(f)).state).toBe("unknown");
    await requestBrowserAgentRespawn(f.db, {
      projectId: f.s.projectId,
      taskId: f.s.taskId,
      agentId: f.agentId,
      commandId: ulid(),
      userId: f.s.userId,
    });
    expect(await closureOf(f)).toEqual({ phase: "execute", outcome: null, closureCause: null });
  });
  it("refuses a stale cycle and compensates another close", async () => {
    const f = await fixture();
    expect(await arm(f, [], 1)).toEqual({ armed: false });
    const first = await arm(f);
    const second = await arm(f);
    if (!first.armed || !second.armed) throw new Error("failure effect was not armed");
    const [leased] = await claimEffects(f.db, {
      kinds: ["runtime_processing_failure"],
      effectIds: [second.effectId],
      limit: 1,
    });
    if (!leased) throw new Error("failed to claim effect");
    expect(
      (
        await handleRuntimeProcessingFailure(
          { ...leased, originCycle: leased.originCycle - 1 },
          { db: f.db },
        )
      ).outcome,
    ).toBe("compensated");
    await runEffectSweep(f.db, {
      kinds: ["runtime_processing_failure"],
      effectIds: [first.effectId],
    });
    expect((await handleRuntimeProcessingFailure(leased, { db: f.db })).outcome).toBe(
      "compensated",
    );
  });
  it("compensates setup without closing it", async () => {
    const f = await fixture();
    const setup = await scaffoldTask(f.db, { taskStatus: "created", withWorker: false });
    const target = { ...f, s: setup, agentId: setup.coordinator.id };
    const effect = await arm(target);
    if (!effect.armed) throw new Error("failure effect was not armed");
    const [leased] = await claimEffects(f.db, {
      kinds: ["runtime_processing_failure"],
      effectIds: [effect.effectId],
      limit: 1,
    });
    if (!leased) throw new Error("failed to claim effect");
    expect((await handleRuntimeProcessingFailure(leased, { db: f.db })).outcome).toBe(
      "compensated",
    );
    expect((await closureOf(target))?.phase).toBe("setup");
  });
  it("ignores evidence for an old identity when the row has a non-live successor", async () => {
    const f = await fixture({ withWorker: true, parkedWorker: true });
    const worker = await row(f, f.workerId);
    const successor = crypto.randomUUID();
    await f.db
      .update(agents)
      .set({ turnIncarnationId: successor, executionGeneration: 2 })
      .where(eq(agents.id, worker.id));
    await armAndSweep(f, [
      {
        agentId: worker.id,
        runtimeId: f.runtimeId,
        executionGeneration: 1,
        spawnIncarnationId: crypto.randomUUID(),
      },
    ]);
    expect(
      await f.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.s.taskId),
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.target, String(worker.id)),
          ),
        ),
    ).toHaveLength(0);
    expect((await row(f, worker.id)).turnIncarnationId).toBe(successor);
  });
  it("preserves the exact evidence through teardown budget overflow", async () => {
    const f = await fixture();
    const rows = await f.db
      .insert(agents)
      .values(
        Array.from({ length: MAX_EFFECT_INTENTS }, (_, i) => ({
          taskId: f.s.taskId,
          roleId: f.s.workerRoleId,
          runtimeId: f.runtimeId,
          state: "unknown" as const,
          turnIncarnationId: crypto.randomUUID(),
          agentConfig: { type: "claude" as const, model: "opus" },
          worktreePath: "",
          branchName: "branch",
          wireName: `worker_${i + 1}`,
          instanceIndex: i + 1,
        })),
      )
      .returning();
    const reports = rows.map((owner) => {
      if (!owner.turnIncarnationId) throw new Error("missing owner identity");
      return {
        agentId: owner.id,
        runtimeId: f.runtimeId,
        executionGeneration: owner.executionGeneration,
        spawnIncarnationId: owner.turnIncarnationId,
      };
    });
    await armAndSweep(f, reports);
    const all = await f.db.select().from(taskEffects).where(eq(taskEffects.taskId, f.s.taskId));
    const continuation = all.find(
      (effect) =>
        effect.effectKind === "db_repair" &&
        JSON.stringify(effect.payload).includes("terminal_teardown_backfill:"),
    );
    if (!continuation) throw new Error("expected teardown continuation");
    await runEffectSweep(f.db, { kinds: ["db_repair"], effectIds: [continuation.id] });
    const stops = await f.db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, f.s.taskId), eq(taskEffects.effectKind, "runtime_stop")));
    expect(stops).toHaveLength(MAX_EFFECT_INTENTS + 1);
    for (const report of reports)
      expect(
        stops.find((stop) => stop.agentId === String(report.agentId))?.spawnIncarnationId,
      ).toBe(report.spawnIncarnationId);
  });
});
