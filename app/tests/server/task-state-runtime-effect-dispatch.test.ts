import { seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "@/server/runtime/command-timeouts";
import { effectLeaseRemainingMs, shortenEffectLease } from "../helpers/effect-retry-clock";
import { seedVerifiedGitAgents } from "../helpers/verified-git-execution";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { LEGACY_PROVISION_WAIT } from "@/lib/task-state/first-start-provision";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { resolveEffectiveFirstStartLaunchSpec } from "@/server/task-state/effective-launch";
import { requestPendingInputDrain } from "@/server/engine/delivery";
import { AUTO_START_MAX } from "@/server/engine/auto-start-budget";
import {
  pauseTaskExecution,
  reconcileAdmittedTaskResumeOwner,
  resumeTaskExecution,
} from "@/server/engine/task-pause";
import { readTaskInputExecutionBlocked } from "@/server/task-state/input-readiness";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import type { JsonObject } from "@/lib/json-value";
import { resetCounterForUserAction } from "@/server/engine/system-input-counter";
import { taskPresentationStateFromEntity } from "@/lib/task-state/presentation-dto";
import { resolveTaskCard } from "@/server/engine/task-views";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  settleExactRuntimeSpawnEffectFromEvidence,
  settleRuntimeSpawnEffectsFromEvidence,
} from "@/server/task-state/effects/runtime-spawn-settlement";
import { isRuntimeQuiet } from "@/server/runtime/idle";
import { runtimeReservationCountSql } from "@/server/task-state/runtime-capacity";
import { runtimeCommittedAgentIdsSql } from "@/server/task-state/runtime-occupancy-sql";
import {
  effectRetryExhaustedSql,
  readRuntimeRetryPolicy,
} from "@/server/task-state/effects/runtime-retry";
import { flushBackgroundWork } from "@/server/engine/background";
import { durableSpawnLaunchSchema } from "@/server/task-state/durable-spawn-launch";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { confirmValidatorRecycleStop } from "@/server/task-state/effects/validator-recycle-confirmation";
import { claimEffects } from "@/server/task-state/effects/claim";
import {
  completeEffect,
  markDispatched,
  failEffect,
  renewLease,
} from "@/server/task-state/effects/lease";
import {
  recoverExpiredEffectLeases,
  sweepExpiredLeases,
} from "@/server/task-state/effects/recovery";
import { settleLostRuntimeCommands } from "@/server/engine/lost-runtime-commands";
import { setTestDb } from "@/server/db/client";
import { closeRuntimeSession, handleRuntimeSignal } from "@/server/runtime/signals";
import { activeAgentsSignal, testSignalContext } from "../helpers/runtime-signal";
import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { requestHardDeletion } from "@/server/engine/hard-deletion";
import { effectRetryClock } from "../helpers/effect-retry-clock";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, DrizzleQueryError, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import type { AppDb } from "@/server/db/client";
import type { SessionAuthority } from "@/server/runtime/session-authority";

type TestRespawnAgent = (
  db: AppDb,
  agentId: number,
  opts: NonNullable<Parameters<typeof import("@/server/engine/lifecycle").respawnAgent>[2]>,
) => Promise<"stale" | undefined>;

const runtimeMocks = await vi.hoisted(async () => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    authority: null as SessionAuthority | null,
    sendRuntimeCommand: checkedRuntimeCommandMock(),
    respawnAgent: vi.fn<TestRespawnAgent>(),
  };
});

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { checkedSpyOn } = await import("../helpers/runtime-command-mocks");
  checkedSpyOn(actual, "sendRuntimeCommand").mockImplementation(runtimeMocks.sendRuntimeCommand);
  return actual;
});

vi.mock("@/server/engine/lifecycle", { spy: true });
import { respawnAgent } from "@/server/engine/lifecycle";

import {
  agents,
  runtimeSignalReceipts,
  events,
  members,
  pendingAgentInputs,
  projects,
  roles,
  runtimes,
  taskEffects,
  taskAgentResumeOwners,
  taskStates,
  tasks,
  todos,
  validations,
  users,
} from "@/server/db/schema";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { settleEffectOwnerMutation } from "@/server/task-state/effects/settlement";
import { markAmbiguous } from "@/server/task-state/effects/lease";
import { recheckEffectExecution } from "@/server/task-state/effects/pre-execution";
import * as entityPublication from "@/server/task-state/entity-publication";
import * as runtimeSignals from "@/server/runtime/signals";
import { finalizeStaleFirstStart } from "@/server/task-state/effects/first-start-finalization";
import {
  dispatchArmedRuntimeSpawn,
  handleRuntimeWakeEffect,
  runtimeSpawnAttemptFromEffect,
  runtimeWakeAttemptFromEffect,
} from "@/server/task-state/effects/runtime-spawn";
import {
  authorityForRuntime,
  isRuntimeConnected,
  markRuntimeReady,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { CommandAckRejectedError, type sendRuntimeCommand } from "@/server/runtime/commands";
import { CommandAckLostError, CommandNotDispatchedError } from "@/server/runtime/command-errors";
import { SessionSupersededError, sessionAuthority } from "@/server/runtime/session-authority";
import { WakeupLeaseLostError } from "@/server/scheduler/wakeup-lease-lost-error";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { maybeRecycleValidator } from "@/server/engine/validator-session-lifecycle";
import { openRound } from "@/server/engine/validation-rounds";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { runSendBoundary, runSpawnDispatchBoundary } from "../helpers/runtime-command-mocks";
import {
  connectTestRuntime,
  createTestRuntime,
  offboardRuntimeAssignee,
} from "../helpers/runtime-fixtures";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeAll(async () => {
  ({ db, pglite } = await createTestDatabase());
});

afterAll(async () => {
  await destroyTestDatabase(pglite);
});

beforeEach(() => {
  resetRuntimeConnectionsForTests();
  runtimeMocks.authority = null;
  vi.mocked(authorityForRuntime)
    .mockReset()
    .mockImplementation(() => runtimeMocks.authority);
  runtimeMocks.sendRuntimeCommand.mockReset();
  runtimeMocks.respawnAgent.mockReset();
  vi.mocked(respawnAgent).mockImplementation((db, agentId, opts) =>
    runtimeMocks.respawnAgent(db, agentId, opts ?? {}),
  );
});

async function insertRuntimeEffect(
  kind: "runtime_stop" | "runtime_spawn" | "runtime_input" | "runtime_wake",
  reason: string,
  runtimeOwner: "account" | "user" = "account",
  taskStatus: "running" | "cancelled" = "running",
  target: "coordinator" | "worker" = "coordinator",
) {
  const scaffold = await scaffoldTask(db, {
    withWorker: target === "worker",
    taskStatus,
    taskNumber: Math.floor(Math.random() * 1_000_000) + 1,
    taskSlug: `eff-${ulid().slice(-10).toLowerCase()}`,
  });
  const owner = target === "worker" ? scaffold.worker : scaffold.coordinator;
  if (!owner) throw new Error("Missing runtime effect agent fixture");
  const runtime = await createTestRuntime(db, {
    accountId: scaffold.accountId,
    assigneeUserId: runtimeOwner === "user" ? scaffold.userId : undefined,
  });
  const connectionId = crypto.randomUUID();
  const authority = sessionAuthority(runtime.runtimeId, connectionId, 1);
  runtimeMocks.authority = authority;
  const incarnation = crypto.randomUUID();
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  markRuntimeReady(runtime.runtimeId, connectionId, 1);
  await db.update(tasks).set({ runtimeId: runtime.runtimeId }).where(eq(tasks.id, scaffold.taskId));
  await db
    .update(agents)
    .set({
      runtimeId: runtime.runtimeId,
      executionGeneration: 7,
      turnIncarnationId: incarnation,
      // Input targets a committed process; a pid-null target waits for AgentSpawned.
      ...(kind === "runtime_input" ? { pid: 4242 } : {}),
    })
    .where(eq(agents.id, owner.id));
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, scaffold.taskId));
  if (!state) throw new Error("missing task state");
  const [effect] = await db
    .insert(taskEffects)
    .values({
      id: ulid(),
      taskId: scaffold.taskId,
      effectKind: kind,
      target: String(owner.id),
      runtimeId: runtime.runtimeId,
      agentId: String(owner.id),
      executionGeneration: 7,
      spawnIncarnationId: incarnation,
      originCycle: state.cycle,
      payload:
        kind === "runtime_spawn"
          ? { requestId: ulid() }
          : kind === "runtime_input"
            ? { input: reason }
            : { reason },
    })
    .returning();
  if (!effect) throw new Error("missing runtime effect");
  return { effect, authority, scaffold, runtime, agentId: owner.id };
}

describe("runtime effect ACK lease", () => {
  it.each([
    ["runtime_spawn", "SpawnAgent"],
    ["runtime_input", "SendInput"],
    ["runtime_stop", "StopAgent"],
    ["input_interrupt", "InterruptAgent"],
  ] as const)("extends %s at the %s fence", async (kind, commandType) => {
    const { effect } = await insertRuntimeEffect(
      kind === "input_interrupt" ? "runtime_input" : kind,
      "effect ACK lease",
    );
    if (kind === "input_interrupt") {
      await db
        .update(agents)
        .set({ state: "working", turnEpoch: 0 })
        .where(eq(agents.id, Number(effect.agentId)));
      await db
        .update(taskEffects)
        .set({ effectKind: kind, payload: { pendingInputId: ulid() }, turnEpoch: 0 })
        .where(eq(taskEffects.id, effect.id));
    }
    const writes: string[] = [];
    const remainingAckMargins: number[] = [];
    const recordLease = async (timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS) => {
      remainingAckMargins.push((await effectLeaseRemainingMs(db, effect.id)) - timeoutMs);
    };
    if (kind === "runtime_spawn") {
      runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
        const before = opts.beforeSpawnDispatch;
        if (!before) throw new Error("Missing spawn dispatch marker");
        await before();
        await shortenEffectLease(db, effect.id);
        await runSpawnDispatchBoundary({ ...opts, beforeSpawnDispatch: undefined }, () =>
          writes.push("SpawnAgent"),
        );
        await recordLease();
        return undefined;
      });
    } else {
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        const [, command, timeout, , commandId, before, fence] = args;
        if (kind === "runtime_stop") {
          if (!before) throw new Error("Missing stop dispatch boundary");
          await shortenEffectLease(db, effect.id);
          await runSendBoundary(args, () => {
            writes.push(command.type);
          });
        } else {
          if (!fence) throw new Error("Missing runtime dispatch fence");
          await before?.();
          await shortenEffectLease(db, effect.id);
          await fence(() => {
            writes.push(command.type);
          });
        }
        await recordLease(timeout);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: commandId ?? effect.id,
          accepted: true,
        };
      });
    }
    await runEffectSweep(db, { effectIds: [effect.id], limit: 1 });
    expect(writes).toEqual([commandType]);
    expect(remainingAckMargins).toHaveLength(1);
    expect(remainingAckMargins[0]).toBeGreaterThan(2_000);
  });

  it("does not shorten a longer lease when sending", async () => {
    const { effect } = await insertRuntimeEffect("runtime_input", "long effect lease");
    const leaseAtSend: (Date | null | undefined)[] = [];
    const longExpiry = new Date(Date.now() + 120_000);
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      const [, command, , , commandId, before, fence] = args;
      if (command.type !== "SendInput" || !before || !fence)
        throw new Error("Missing input dispatch boundary");
      await before();
      await db
        .update(taskEffects)
        .set({ leaseExpiresAt: longExpiry })
        .where(eq(taskEffects.id, effect.id));
      await fence(() => undefined);
      const [current] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      leaseAtSend.push(current?.leaseExpiresAt);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: commandId ?? effect.id,
        accepted: true,
      };
    });
    expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
      completed: 1,
    });
    expect(leaseAtSend).toEqual([longExpiry]);
  });

  it("extends the lease for each send of an invalidation stop and keeps a longer renewal", async () => {
    const { effect, scaffold, agentId } = await insertRuntimeEffect("runtime_stop", "invalidation");
    await seedVerifiedGitCoordinator(db, scaffold);
    const [agent] = await db
      .update(agents)
      .set({
        pid: null,
        executionGeneration: 8,
        errorType: "execution_repo_invalidated",
        stopReason: "execution_repo_invalidated",
        worktreePath: "/worktrees/invalidated",
      })
      .where(eq(agents.id, agentId))
      .returning();
    if (agent?.executionRepo?.kind !== "git") throw new Error("Missing Git fixture");
    await db
      .update(taskEffects)
      .set({
        payload: {
          reason: "execution scope invalidated",
          executionInvalidationCleanup: {
            supersedingExecutionGeneration: 8,
            worktreePath: agent.worktreePath,
            repoUrl: agent.executionRepo.effectiveRepoUrl,
            verifiedOwner: agent.executionRepo.verifiedOwner,
            purgeSession: true,
          },
        },
      })
      .where(eq(taskEffects.id, effect.id));

    const writes: string[] = [];
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      if (!args[6]) throw new Error("Missing invalidation dispatch fence");
      await shortenEffectLease(db, effect.id);
      await runSendBoundary(args, () => {
        writes.push(args[1].type);
      });
      expect(await effectLeaseRemainingMs(db, effect.id)).toBeGreaterThan(
        (args[2] ?? DEFAULT_COMMAND_TIMEOUT_MS) + 2_000,
      );
      if (args[1].type === "StopAgent") {
        const [stopped] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
        if (!stopped?.leaseToken) throw new Error("Missing live stop lease");
        expect(
          await renewLease(db, { id: effect.id, leaseToken: stopped.leaseToken }, 1),
        ).toMatchObject({ outcome: "applied", effect: { leaseExpiresAt: stopped.leaseExpiresAt } });
      }
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? effect.id,
        accepted: true,
      };
    });
    expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
      completed: 1,
    });
    expect(writes).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
  });
});

async function makeLifecycleOwnedFirstStart(
  effect: typeof taskEffects.$inferSelect,
  options: { schedulerClaim?: boolean; queueRuntimeId?: string | null } = {},
) {
  if (
    typeof effect.payload !== "object" ||
    effect.payload === null ||
    Array.isArray(effect.payload)
  ) {
    throw new Error("runtime spawn payload fixture is not an object");
  }
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, effect.taskId));
  if (state?.lastLifecycleEventId == null) throw new Error("first-start lifecycle origin missing");
  const originId = ulid();
  await db.insert(events).values({
    id: originId,
    taskId: effect.taskId,
    eventType: "TaskExecutionStarted",
    source: "system",
    payload: { type: "TaskExecutionStarted", cycle: state.cycle, planId: null },
    lifecycleSubjectKind: "task",
    lifecycleTaskId: effect.taskId,
    previousLifecycleEventId: state.lastLifecycleEventId,
  });
  await db
    .update(taskStates)
    .set({ lastLifecycleEventId: originId, lastLifecycleSubjectKind: "task" })
    .where(eq(taskStates.taskId, effect.taskId));
  let schedulerClaimId: string | null = null;
  let schedulerClaim: {
    id: string;
    projectId: string;
    queueId: string;
    runtimeId: string;
    kind: "start";
    cycle: number;
    planId: null;
    slotKey: string;
    queueRuntimeId?: string | null;
  } | null = null;
  if (options.schedulerClaim === true) {
    const [task] = await db.select().from(tasks).where(eq(tasks.id, effect.taskId));
    if (!task || effect.runtimeId === null) throw new Error("scheduler first-start owner missing");

    const queueId = ulid();
    schedulerClaimId = ulid();

    schedulerClaim = {
      id: schedulerClaimId,
      projectId: task.projectId,
      queueId,
      runtimeId: effect.runtimeId,
      kind: "start",
      cycle: state.cycle,
      planId: null,
      slotKey: `${queueId}:${effect.runtimeId}:0`,
      ...(options.queueRuntimeId === undefined ? {} : { queueRuntimeId: options.queueRuntimeId }),
    };
  }
  const [armed] = await db
    .update(taskEffects)
    .set({
      originKey: `lifecycle:${originId}`,
      payload: { ...effect.payload, firstStart: true, schedulerClaimId, schedulerClaim },
    })
    .where(eq(taskEffects.id, effect.id))
    .returning();
  if (!armed) throw new Error("first-start effect missing");
  await db
    .update(agents)
    .set({ state: "unknown", pid: null, stoppedAt: new Date(), runningSince: null })
    .where(eq(agents.id, Number(effect.agentId)));
  return armed;
}

describe("runtime process effect dispatch", () => {
  it.each([false, true])(
    "checks the first-start cap again at settlement (user reset: %s)",
    async (userReset) => {
      const { effect, scaffold } = await insertRuntimeEffect("runtime_spawn", "first-start-cap");
      const first = await makeLifecycleOwnedFirstStart(effect);
      if (
        first.payload === null ||
        typeof first.payload !== "object" ||
        Array.isArray(first.payload)
      )
        throw new Error("first-start payload missing");
      const [armed] = await db
        .update(taskEffects)
        .set({ payload: { ...first.payload, restartBudget: "charge" } })
        .where(eq(taskEffects.id, effect.id))
        .returning();
      if (!armed) throw new Error("first-start effect missing");
      const id = scaffold.coordinator.id;
      await db.update(agents).set({ autoStartCount: AUTO_START_MAX }).where(eq(agents.id, id));
      let refused = false;
      let sends = 0;
      runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
        try {
          await runSpawnDispatchBoundary(opts);
        } catch (error) {
          refused = true;
          if (userReset) await resetCounterForUserAction(db, id);
          throw error;
        }
        sends++;
        return undefined;
      });

      await dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(armed));
      expect(refused).toBe(true);
      expect(sends).toBe(0);
      const [owner] = await db.select().from(agents).where(eq(agents.id, id));
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id));
      const refusals = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, scaffold.taskId), eq(events.eventType, "AutoRespawnRefused")));
      if (userReset) {
        expect(owner).toMatchObject({ pid: null, errorType: null, autoStartCount: 0 });
        expect(settled).toMatchObject({ state: "pending", autoStartChargedAt: null });
        expect(refusals).toHaveLength(0);
      } else {
        expect(owner).toMatchObject({
          pid: null,
          state: "errored",
          errorType: "restart_loop",
          autoStartCount: AUTO_START_MAX,
        });
        expect(settled).toMatchObject({ state: "dead", autoStartChargedAt: null });
        expect(refusals).toMatchObject([
          { payload: { limit: "auto_start_cap", attempts: AUTO_START_MAX } },
        ]);
      }
    },
  );

  it("settles legacy claim-bearing in-flight spawn evidence and counts its process once", async () => {
    const { effect, runtime } = await insertRuntimeEffect("runtime_spawn", "legacy-evidence");
    const armed = await makeLifecycleOwnedFirstStart(effect, { schedulerClaim: true });

    const now = new Date();
    await db
      .update(taskEffects)
      .set({ state: "ambiguous", dispatchedAt: now, attemptState: "dispatched" })
      .where(eq(taskEffects.id, armed.id));
    const agentId = Number(armed.agentId);
    const incarnation = armed.spawnIncarnationId;
    if (!incarnation || armed.executionGeneration === null)
      throw new Error("missing spawn identity");
    await db
      .update(agents)
      .set({
        pid: 12345,
        state: "working",
        processUnconfirmedAt: now,
        processUnconfirmedIncarnationId: incarnation,
      })
      .where(eq(agents.id, agentId));
    const occupancy = async () => {
      const result = await db.execute<{ occupied: number }>(sql`SELECT
        (SELECT count(*)::integer FROM (${runtimeCommittedAgentIdsSql({ runtimeId: runtime.runtimeId })}) committed) +
        ${runtimeReservationCountSql({ runtimeId: runtime.runtimeId, dbNow: now })} AS occupied`);
      return result.rows[0]?.occupied;
    };
    expect(await occupancy()).toBe(1);
    const evidence = {
      runtimeId: runtime.runtimeId,
      agentId,
      executionGeneration: armed.executionGeneration,
      spawnIncarnationId: incarnation,
    };
    expect(await settleExactRuntimeSpawnEffectFromEvidence(db, armed.id, evidence)).toBe(true);
    expect(await settleExactRuntimeSpawnEffectFromEvidence(db, armed.id, evidence)).toBe(false);
    expect(await occupancy()).toBe(1);
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id));
    expect(settled?.state).toBe("succeeded");
    expect(settled?.payload).toEqual(armed.payload);
  });

  it("keeps a failure episode through a multi-day capacity wait and grants a fresh retry window after admission", async () => {
    const { effect, runtime } = await insertRuntimeEffect("runtime_spawn", "capacity-retry-clock");
    const firstFailed = new Date(Date.now() - 3 * 24 * 60 * 60_000);
    const waitingSince = new Date(firstFailed.getTime() + 60_000);
    await db
      .update(runtimes)
      .set({ connectedAt: firstFailed })
      .where(eq(runtimes.id, runtime.runtimeId));
    await db
      .update(agents)
      .set({ state: "unknown", pid: null })
      .where(eq(agents.id, Number(effect.agentId)));
    await db
      .update(taskEffects)
      .set({
        capacityWaitingSince: waitingSince,
        retryAttempts: 3,
        retryFirstFailedAt: firstFailed,
        availableAt: firstFailed,
      })
      .where(eq(taskEffects.id, effect.id));
    const [claimed] = await claimEffects(db, {
      effectIds: [effect.id],
      kinds: ["runtime_spawn"],
      limit: 1,
    });
    if (!claimed) throw new Error("capacity waiter was exhausted at claim");
    expect(await readRuntimeRetryPolicy(db, effect.id)).toMatchObject({
      waiting: true,
      firstFailedAt: null,
    });
    expect(
      await failEffect(db, {
        effect: claimed,
        leaseToken: claimed.leaseToken,
        error: "lease recovery while waiting",
        reconciliation: null,
      }),
    ).toMatchObject({
      outcome: "applied",
      classification: "pending",
      effect: { retryAttempts: 3, retryFirstFailedAt: firstFailed, retryNotBefore: null },
    });
    await db
      .update(taskEffects)
      .set({ availableAt: new Date(0) })
      .where(eq(taskEffects.id, effect.id));
    const [admitted] = await claimEffects(db, {
      effectIds: [effect.id],
      kinds: ["runtime_spawn"],
      limit: 1,
    });
    if (!admitted) throw new Error("waiting owner missing");
    expect(await markDispatched(db, admitted)).toMatchObject({
      outcome: "applied",
      effect: { capacityWaitingSince: null },
    });
    const policy = await readRuntimeRetryPolicy(db, effect.id);
    expect(policy.waiting).toBe(false);
    expect(policy.firstFailedAt?.getTime()).toBeGreaterThanOrEqual(Date.now() - 10_000);
    const [fresh] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    if (!fresh) throw new Error("admitted owner missing");
    expect(
      await failEffect(db, {
        effect: { ...fresh, attemptState: "claimed" },
        leaseToken: admitted.leaseToken,
        error: "definitive retry after admission",
        reconciliation: null,
      }),
    ).toMatchObject({
      outcome: "applied",
      effect: { retryAttempts: 4, retryFirstFailedAt: firstFailed, retryGaveUpAt: null },
    });
    expect(
      (
        await db
          .select({ exhausted: effectRetryExhaustedSql() })
          .from(taskEffects)
          .where(eq(taskEffects.id, effect.id))
      )[0]?.exhausted,
    ).toBe(false);
  });

  it("checks first-start task and origin without consulting legacy claims or queues", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "first-start-preflight");
    const armed = await makeLifecycleOwnedFirstStart(effect, { schedulerClaim: true });
    const observed = observeTestDatabase(pglite);
    expect(await recheckEffectExecution(observed.db, armed)).toEqual({ outcome: "approved" });
    expect(observed.queries).toHaveLength(2);
    expect(observed.queries[0]?.sql).not.toContain("task_scheduler_claims");
    expect(observed.queries[0]?.sql).not.toContain('join "queues"');
    expect(observed.queries[1]?.sql).toContain('from "agents"');
    expect(observed.queries.some((q) => q.sql.includes("task_agent_resume_owners"))).toBe(false);

    expect(await recheckEffectExecution(db, armed)).toMatchObject({
      outcome: "approved",
    });
  });

  it("refuses an unsupported committed first-start selection before marking dispatch", async () => {
    const { effect, runtime } = await insertRuntimeEffect("runtime_spawn", "catalog-refusal");
    const armed = await makeLifecycleOwnedFirstStart(effect);
    const effectiveLaunch = await resolveEffectiveFirstStartLaunchSpec({
      runtimeId: runtime.runtimeId,
      activeConnectionId: null,
      activeConnectionSeq: null,
      availableAdapters: [
        { id: "claude", name: "Claude", models: [{ id: "opus", efforts: ["medium"] }] },
      ],
      config: { type: "claude", model: "opus", effort: "medium" },
    });
    await db
      .update(runtimes)
      .set({ availableAdapters: [] })
      .where(eq(runtimes.id, runtime.runtimeId));
    await db
      .update(taskEffects)
      .set({
        payload: { requestId: ulid(), firstStart: true, effectiveLaunch },
      })
      .where(eq(taskEffects.id, armed.id));
    const send = vi.fn();
    const marked = vi.fn();
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await opts.spawnDispatchFenceForLaunch?.(send, {
        initialPrompt: "prompt",
        sessionId: undefined,
        sessionProvisional: false,
        sessionResumePolicy: "required",
        fingerprint: {
          version: 1,
          audience: "coordinator",
          agentConfig: { type: "claude", model: "opus", effort: "medium" },
        },
        guardrailPolicy: { commandPrefixes: [], commandLabels: [] },
        spawnIncarnationId: armed.spawnIncarnationId ?? "missing",
      });
      return undefined;
    });
    await runEffectSweep(db, {
      effectIds: [armed.id],
      limit: 1,
      afterRuntimeDispatchMarked: marked,
    });
    expect(send).not.toHaveBeenCalled();
    expect(marked).not.toHaveBeenCalled();
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id));
    expect(settled).toMatchObject({ state: "dead", attemptState: "claimed", dispatchedAt: null });
  });

  for (const afterMarker of [false, true]) {
    it.each(["account", "project"] as const)(
      `terminally settles refused first-start, recovery and wake after %s deletion (${afterMarker ? "after" : "before"} marker)`,
      async (scope) => {
        for (const kind of ["first-start", "recovery", "wake"] as const) {
          const { effect, scaffold } = await insertRuntimeEffect(
            "runtime_spawn",
            `deletion:${scope}:${kind}`,
          );
          let armed =
            kind === "first-start"
              ? await makeLifecycleOwnedFirstStart(effect, { schedulerClaim: true })
              : effect;
          if (kind !== "first-start")
            await db
              .update(agents)
              .set({ state: "unknown", pid: null })
              .where(eq(agents.id, scaffold.coordinator.id));
          if (kind === "wake") {
            const [wake] = await db
              .update(taskEffects)
              .set({ effectKind: "runtime_wake", payload: {} })
              .where(eq(taskEffects.id, effect.id))
              .returning();
            if (!wake) throw new Error("missing wake");
            armed = wake;
          }
          const inputId = ulid();
          await db.insert(pendingAgentInputs).values({
            id: inputId,
            taskId: scaffold.taskId,
            targetAgentId: scaffold.coordinator.id,
            kind: "review_notice",
            payload: "prompt input",
            dispatchClaimedAt: new Date(),
            deliveryAttemptId: ulid(),
            sentSpawnIncarnationId: armed.spawnIncarnationId,
          });
          let sends = 0;
          const admitDeletion = () =>
            requestHardDeletion(db, {
              target:
                scope === "account"
                  ? { kind: "account", accountId: scaffold.accountId }
                  : {
                      kind: "project",
                      accountId: scaffold.accountId,
                      projectId: scaffold.projectId,
                    },
              actorUserId: scaffold.userId,
              forceAbandonSlackCanvases: false,
              forceAbandonSlackTokens: false,
            });
          runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
            if (!afterMarker) await admitDeletion();
            await opts.spawnDispatchFenceForLaunch?.(
              () => {
                sends += 1;
              },
              {
                initialPrompt: "restricted prompt",
                sessionId: undefined,
                sessionProvisional: false,
                sessionResumePolicy: "required",
                fingerprint: {
                  version: 1,
                  audience: "coordinator",
                  agentConfig: { type: "claude", model: "opus", effort: null },
                },
                guardrailPolicy: { commandPrefixes: [], commandLabels: [] },
                spawnIncarnationId: armed.spawnIncarnationId ?? "missing",
              },
            );
            return undefined;
          });
          await runEffectSweep(db, {
            effectIds: [armed.id],
            limit: 1,
            afterRuntimeDispatchMarked: afterMarker
              ? async () => {
                  await admitDeletion();
                }
              : undefined,
          });
          expect(sends).toBe(0);
          const [persisted] = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, armed.id));
          expect(persisted).toMatchObject({
            state: "dead",
            leaseToken: null,
            leaseExpiresAt: null,
          });
          expect(persisted?.lastError).toContain("DeletionStartedError");
          const [input] = await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, inputId));
          expect(input).toMatchObject({
            dispatchClaimedAt: null,
            deliveryAttemptId: null,
            sentSpawnIncarnationId: null,
          });
          expect(
            (
              await db.select().from(taskEffects).where(eq(taskEffects.taskId, scaffold.taskId))
            ).filter((e) => e.effectKind === "agent_spawn_request"),
          ).toEqual([]);
        }
      },
    );
  }

  it.each(["newer process", "accepted reservation", "lost lease"] as const)(
    "deletion refusal preserves a %s owner",
    async (caseName) => {
      const { effect, scaffold } = await insertRuntimeEffect(
        "runtime_spawn",
        `deletion-preserve:${caseName}`,
      );
      const armed = await makeLifecycleOwnedFirstStart(effect, { schedulerClaim: true });

      const oldInput = ulid();
      const newInput = ulid();
      const newerIncarnation = ulid();
      const newerLease = ulid();
      for (const [id, incarnation] of [
        [oldInput, armed.spawnIncarnationId],
        [newInput, newerIncarnation],
      ] as const) {
        await db.insert(pendingAgentInputs).values({
          id,
          taskId: scaffold.taskId,
          targetAgentId: scaffold.coordinator.id,
          kind: "review_notice",
          payload: "input",
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: ulid(),
          sentSpawnIncarnationId: incarnation,
        });
      }
      let sends = 0;
      runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
        await opts.spawnDispatchFenceForLaunch?.(
          () => {
            sends += 1;
          },
          {
            initialPrompt: "test",
            sessionId: undefined,
            sessionProvisional: false,
            sessionResumePolicy: "required",
            fingerprint: {
              version: 1,
              audience: "coordinator",
              agentConfig: { type: "claude", model: "opus", effort: null },
            },
            guardrailPolicy: { commandPrefixes: [], commandLabels: [] },
            spawnIncarnationId: armed.spawnIncarnationId ?? "missing",
          },
        );
        return undefined;
      });
      await runEffectSweep(db, {
        effectIds: [armed.id],
        limit: 1,
        afterRuntimeDispatchMarked: async () => {
          await requestHardDeletion(db, {
            target: {
              kind: "project",
              accountId: scaffold.accountId,
              projectId: scaffold.projectId,
            },
            actorUserId: scaffold.userId,
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          });
          if (caseName === "newer process")
            await db
              .update(agents)
              .set({
                executionGeneration: 8,
                turnIncarnationId: newerIncarnation,
                pid: 12345,
                state: "working",
                runtimeSpawnAcceptedIncarnationId: newerIncarnation,
                runtimeSpawnAcceptedConnectionSeq: 1,
              })
              .where(eq(agents.id, scaffold.coordinator.id));
          if (caseName === "accepted reservation")
            await db
              .update(agents)
              .set({
                runtimeSpawnAcceptedIncarnationId: armed.spawnIncarnationId,
                runtimeSpawnAcceptedConnectionSeq: 1,
              })
              .where(eq(agents.id, scaffold.coordinator.id));
          if (caseName === "lost lease")
            await db
              .update(taskEffects)
              .set({ leaseToken: newerLease })
              .where(eq(taskEffects.id, armed.id));
        },
      });
      expect(sends).toBe(0);
      const [owner] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
      const [persisted] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id));

      const [old] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, oldInput));
      const [newer] = await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, newInput));
      expect(newer?.sentSpawnIncarnationId).toBe(newerIncarnation);
      if (caseName === "lost lease") {
        expect(persisted).toMatchObject({ state: "leased", leaseToken: newerLease });

        expect(old?.sentSpawnIncarnationId).toBe(armed.spawnIncarnationId);
      } else {
        expect(persisted).toMatchObject({ state: "dead", leaseToken: null });

        if (caseName === "newer process") {
          expect(owner).toMatchObject({
            executionGeneration: 8,
            turnIncarnationId: newerIncarnation,
            pid: 12345,
            state: "working",
            runtimeSpawnAcceptedIncarnationId: newerIncarnation,
          });
          expect(old?.sentSpawnIncarnationId).toBeNull();
        } else {
          expect(owner).toMatchObject({
            runtimeSpawnAcceptedIncarnationId: armed.spawnIncarnationId,
            runtimeSpawnAcceptedConnectionSeq: 1,
          });
          expect(old?.sentSpawnIncarnationId).toBe(armed.spawnIncarnationId);
        }
      }
    },
  );

  it("does not publish an ACK-only spawn settlement without an agent mutation", async () => {
    const { effect, scaffold } = await insertRuntimeEffect("runtime_spawn", "ack-only");
    const leaseToken = ulid();
    const [leased] = await db
      .update(taskEffects)
      .set({
        state: "leased",
        leaseToken,
        leaseExpiresAt: new Date(Date.now() + 30_000),
        attemptState: "dispatched",
      })
      .where(eq(taskEffects.id, effect.id))
      .returning();
    if (!leased) throw new Error("missing leased spawn");
    const [before] = await db
      .select({ version: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, scaffold.taskId));
    const publish = vi.spyOn(entityPublication, "publishTaskEntityMutationFrame");
    try {
      const result = await settleEffectOwnerMutation(db, leased, (tx) =>
        markAmbiguous(
          tx,
          { id: effect.id, leaseToken },
          {
            kind: "spawn_ack_without_evidence",
            summary: "Spawn ACK accepted without process evidence",
          },
        ),
      );
      expect(result.outcome).toBe("applied");
      const [after] = await db
        .select({ version: tasks.cardChangeSeq })
        .from(tasks)
        .where(eq(tasks.id, scaffold.taskId));
      expect(after).toEqual(before);
      expect(publish).not.toHaveBeenCalled();
    } finally {
      publish.mockRestore();
    }
  });

  it("clears a prior execution's shutdown request before dispatching the spawn", async () => {
    const { effect, scaffold } = await insertRuntimeEffect("runtime_spawn", "stale-shutdown");
    // What a graceful `stop_agent` leaves behind. `respawnAgent` would clear it
    // with the rest of `respawnState`, but a durable spawn effect owns
    // admission here, so both of those live-transition sites are skipped.
    await db
      .update(agents)
      .set({ shutdownRequestedAt: new Date("2026-09-14T07:27:05.405Z") })
      .where(eq(agents.id, scaffold.coordinator.id));
    // The clear lives in the fenced dispatch commit, so the boundary has to run.
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await runSpawnDispatchBoundary(opts);
      return undefined;
    });

    await expect(
      dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(effect)),
    ).resolves.toBe("accepted_unsettled");

    // Left set, the agent comes up healthy and `signals.ts` stops it on its
    // first idle, reading an hours-old shutdown request as current.
    const [after] = await db
      .select({ shutdownRequestedAt: agents.shutdownRequestedAt })
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    expect(after?.shutdownRequestedAt).toBeNull();
  });

  it("keeps a committed spawn on a Shared runtime eligible after the task creator leaves", async () => {
    const { effect, scaffold } = await insertRuntimeEffect("runtime_spawn", "offboarded-creator");
    await db.delete(members).where(eq(members.id, scaffold.membershipId));
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await runSpawnDispatchBoundary(opts);
      return undefined;
    });
    await expect(
      dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(effect)),
    ).resolves.toBe("accepted_unsettled");
    expect(runtimeMocks.respawnAgent).toHaveBeenCalledOnce();
  });

  it("does not send when offboarding deletes the Dedicated runtime at the spawn boundary", async () => {
    const { effect, scaffold, runtime } = await insertRuntimeEffect(
      "runtime_spawn",
      "offboarded-before-send",
      "user",
    );
    let dispatched = false;
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await expect(offboardRuntimeAssignee(db, scaffold)).resolves.toEqual({ removed: true });
      await runSpawnDispatchBoundary(opts, () => {
        dispatched = true;
      });
      return undefined;
    });
    const outcome = await dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(effect));
    expect(outcome).not.toBe("accepted_unsettled");
    expect(runtimeMocks.respawnAgent).toHaveBeenCalledOnce();
    expect(dispatched).toBe(false);
    expect(await db.select().from(runtimes).where(eq(runtimes.id, runtime.runtimeId))).toEqual([]);
    const [stored] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(stored?.dispatchedAt).toBeNull();
  });

  it("fails closed on a legacy goal-child first-start effect without its goal witness", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "legacy-goal-child");
    const legacyGoalEffect = {
      ...effect,
      payload: {
        requestId: ulid(),
        firstStart: true,
        firstStartParentBranch: "private/stale-goal-branch",
      },
    };
    expect(() => runtimeSpawnAttemptFromEffect(legacyGoalEffect)).toThrow(
      /require an exact goal-start witness/i,
    );
    expect(() =>
      runtimeSpawnAttemptFromEffect({
        ...legacyGoalEffect,
        payload: { requestId: ulid(), firstStart: true },
      }),
    ).not.toThrow();
  });

  it("decodes legacy first-start and recovery payloads without double charging", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "legacy-budget");
    expect(
      runtimeSpawnAttemptFromEffect({
        ...effect,
        payload: { requestId: ulid(), firstStart: true },
      }).restartBudget,
    ).toBe("none");
    expect(
      runtimeSpawnAttemptFromEffect({
        ...effect,
        payload: { requestId: ulid() },
      }).restartBudget,
    ).toBe("already_charged");
  });

  it("keeps runtime_spawn and runtime_wake payloads type-specific", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "cross-use");
    const wake = {
      ...effect,
      effectKind: "runtime_wake" as const,
      payload: { reason: "conversation input reopened dormant task" },
    };

    expect(() => runtimeSpawnAttemptFromEffect(wake)).toThrow(/runtime_spawn effect/i);
    expect(() => runtimeWakeAttemptFromEffect(effect)).toThrow(/runtime_wake effect/i);
    expect(() =>
      runtimeSpawnAttemptFromEffect({
        ...effect,
        payload: { reason: "conversation input reopened dormant task" },
      }),
    ).toThrow();
    expect(() =>
      runtimeWakeAttemptFromEffect({
        ...wake,
        payload: { requestId: ulid() },
      }),
    ).toThrow();
  });

  it("keeps live input on a mismatched personal pin while refusing spawn and wake replay", async () => {
    const { effect, scaffold, runtime } = await insertRuntimeEffect(
      "runtime_input",
      "collaborator instruction",
      "user",
    );
    const otherId = ulid();
    await db.insert(users).values({ id: otherId, name: "foreign", email: `${otherId}@test.local` });
    await db.insert(members).values({
      id: ulid(),
      organizationId: scaffold.accountId,
      userId: otherId,
      role: "member",
      createdAt: new Date(),
    });
    await db
      .update(runtimes)
      .set({ assigneeUserId: otherId })
      .where(eq(runtimes.id, runtime.runtimeId));
    let sends = 0;
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args);
      sends += 1;
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? effect.id,
        accepted: true,
      };
    });
    await runEffectSweep(db, { effectIds: [effect.id], kinds: ["runtime_input"], limit: 1 });
    expect(sends).toBe(1);
    // The replayed starts below name a process-less incarnation.
    await db.update(agents).set({ pid: null }).where(eq(agents.id, scaffold.coordinator.id));
    for (const kind of ["runtime_spawn", "runtime_wake"] as const) {
      const [start] = await db
        .update(taskEffects)
        .set({
          effectKind: kind,
          state: "leased",
          attemptState: "claimed",
          dispatchedAt: null,
          leaseToken: ulid(),
          leaseExpiresAt: new Date(Date.now() + 30_000),
          payload: kind === "runtime_spawn" ? { requestId: ulid() } : {},
        })
        .where(eq(taskEffects.id, effect.id))
        .returning();
      if (!start) throw new Error("missing effect");
      const { EFFECT_HANDLERS } = await import("@/server/task-state/effects/routing");
      const result = await EFFECT_HANDLERS[kind](start, { db });
      expect(result.outcome).toBe("retryable");
      if (result.outcome === "retryable") expect(result.error).toContain("placement denied");
    }
    expect(runtimeMocks.respawnAgent).not.toHaveBeenCalled();
    expect((await db.select().from(tasks).where(eq(tasks.id, scaffold.taskId)))[0]?.runtimeId).toBe(
      runtime.runtimeId,
    );
  });

  it("treats a legacy wake payload as budget-free", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "legacy-wake");
    const [wake] = await db
      .update(taskEffects)
      .set({
        effectKind: "runtime_wake",
        payload: {},
        state: "leased",
        leaseToken: ulid(),
        leaseExpiresAt: new Date(Date.now() + 30_000),
      })
      .where(eq(taskEffects.id, effect.id))
      .returning();
    if (!wake) throw new Error("missing legacy wake");
    runtimeMocks.respawnAgent.mockImplementation((_db, _agentId, opts) => {
      expect(opts.spawnAttempt?.restartBudget).toBe("none");
      return Promise.resolve(undefined);
    });

    await expect(handleRuntimeWakeEffect(db, wake)).resolves.toMatchObject({
      outcome: "ambiguous",
    });
    expect(runtimeMocks.respawnAgent).toHaveBeenCalledTimes(1);
  });

  it("dispatches the runtime_stop produced by validator recycling", async () => {
    const scaffold = await scaffoldTask(db, {
      taskStatus: "running",
      workerState: "idle",
      taskNumber: 81,
      taskSlug: "recycle-dispatch",
    });
    if (!scaffold.worker) throw new Error("missing validator worker");
    await db.update(roles).set({ isValidator: true }).where(eq(roles.id, scaffold.workerRoleId));
    await db
      .update(projects)
      .set({ validatorMaxTodos: 0 })
      .where(eq(projects.id, scaffold.projectId));
    const runtime = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    const connectionId = crypto.randomUUID();
    runtimeMocks.authority = sessionAuthority(runtime.runtimeId, connectionId, 1);
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtime.runtimeId));
    markRuntimeReady(runtime.runtimeId, connectionId, 1);
    await db
      .update(tasks)
      .set({ runtimeId: runtime.runtimeId })
      .where(eq(tasks.id, scaffold.taskId));
    await db
      .update(agents)
      .set({
        runtimeId: runtime.runtimeId,
        executionGeneration: 7,
        turnIncarnationId: crypto.randomUUID(),
        pid: 1234,
      })
      .where(eq(agents.id, scaffold.worker.id));
    await db.insert(todos).values({
      id: ulid(),
      taskId: scaffold.taskId,
      seq: 1,
      content: "completed validator work",
      kind: "assignment",
      targetType: "agent",
      targetAgentId: scaffold.worker.id,
      completed: true,
      completedAt: new Date(),
    });
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "missing",
        accepted: true,
      };
    });

    await maybeRecycleValidator(db, String(scaffold.worker.id));
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.taskId, scaffold.taskId));
    expect(effect).toMatchObject({
      effectKind: "runtime_stop",
      agentId: String(scaffold.worker.id),
      executionGeneration: 7,
      payload: { reason: "validator recycle" },
    });

    const result = await runEffectSweep(db, { kinds: ["runtime_stop"], limit: 1 });
    expect(result).toMatchObject({ claimed: 1, completed: 1 });
    expect(runtimeMocks.sendRuntimeCommand.mock.calls[0]?.[1]).toMatchObject({
      type: "StopAgent",
      agentId: String(scaffold.worker.id),
      reason: "validator recycle",
      expectedExecutionGeneration: 7,
      expectedSpawnIncarnationId: effect?.spawnIncarnationId,
    });
  });

  /** One armed validator recycle: token installed, stop effect pending. */
  async function armValidatorRecycle() {
    const scaffold = await scaffoldTask(db, {
      taskStatus: "running",
      workerState: "idle",
      taskNumber: Math.floor(Math.random() * 1_000_000) + 1,
      taskSlug: `recycle-${ulid().slice(-10).toLowerCase()}`,
    });
    const worker = scaffold.worker;
    if (!worker) throw new Error("missing validator worker");
    await db.update(roles).set({ isValidator: true }).where(eq(roles.id, scaffold.workerRoleId));
    await db
      .update(projects)
      .set({ validatorMaxTodos: 0 })
      .where(eq(projects.id, scaffold.projectId));
    const runtime = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    const connectionId = crypto.randomUUID();
    runtimeMocks.authority = sessionAuthority(runtime.runtimeId, connectionId, 1);
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtime.runtimeId));
    markRuntimeReady(runtime.runtimeId, connectionId, 1);
    await db
      .update(tasks)
      .set({ runtimeId: runtime.runtimeId })
      .where(eq(tasks.id, scaffold.taskId));
    await db
      .update(agents)
      .set({
        runtimeId: runtime.runtimeId,
        executionGeneration: 7,
        turnIncarnationId: crypto.randomUUID(),
        pid: 1234,
      })
      .where(eq(agents.id, worker.id));
    await db.insert(todos).values({
      id: ulid(),
      taskId: scaffold.taskId,
      seq: 1,
      content: "completed validator work",
      kind: "assignment",
      targetType: "agent",
      targetAgentId: worker.id,
      completed: true,
      completedAt: new Date(),
    });
    await maybeRecycleValidator(db, String(worker.id));
    const [effect] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.taskId, scaffold.taskId));
    if (!effect) throw new Error("recycle stop was not armed");
    return { scaffold, worker, effect };
  }

  /** Reject the stop the way the runtime does: after the whole send boundary. */
  function rejectStopWith(ackError: string) {
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args);
      throw new CommandAckRejectedError(args[4] ?? "missing", ackError);
    });
  }

  it.each(["ack-first", "exit-first", "lost-ack", "late-exit-after-lost-ack"] as const)(
    "converges exact validator recycle and exit: %s",
    async (order) => {
      const { worker, effect } = await armValidatorRecycle();
      const authority = runtimeMocks.authority;
      if (!authority || !effect.spawnIncarnationId) throw new Error("missing recycle identity");
      const streamEpoch = crypto.randomUUID();
      await setRuntimeStateStream(db, authority.runtimeId, { epoch: streamEpoch, sequence: 0 });
      const signalId = crypto.randomUUID();
      const exit = () =>
        handleRuntimeSignal(
          {
            type: "AgentExited",
            agentId: String(worker.id),
            executionGeneration: 7,
            spawnIncarnationId: effect.spawnIncarnationId ?? "missing",
            streamEpoch,
            stateSequence: 1,
            exitCode: 0,
            signal: null,
            exitReason: "stopped",
          },
          testSignalContext({
            runtimeId: authority.runtimeId,
            connectionId: authority.connectionId,
            sessionAuthority: authority,
            signalId,
          }),
        );
      setTestDb(db);
      try {
        runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
          await runSendBoundary(args);
          if (order === "exit-first" || order === "lost-ack") await exit();
          if (order === "lost-ack" || order === "late-exit-after-lost-ack")
            throw new CommandAckLostError({
              runtimeId: authority.runtimeId,
              commandId: args[4] ?? "missing",
              commandType: "StopAgent",
              dispatchedAt: new Date(),
              message: "lost recycle ACK",
            });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "missing",
            accepted: true,
          };
        });
        if (order === "late-exit-after-lost-ack") {
          expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
            ambiguous: 1,
          });
          await exit();
        }
        expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
          completed: 1,
          ambiguous: 0,
        });
        if (order === "ack-first") await exit();
        await exit();
        expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject({
          executionGeneration: 8,
          state: "unknown",
          pid: null,
          sessionId: null,
        });
        expect(
          (await db.select().from(agents).where(eq(agents.id, worker.id)))[0]
            ?.validatorRecycleStopConfirmedAt,
        ).toBeInstanceOf(Date);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0],
        ).toMatchObject({ state: "succeeded" });
        const effects = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.taskId, effect.taskId));
        expect(
          effects.filter(
            (e) =>
              e.effectKind === "db_repair" &&
              JSON.stringify(e.payload).includes("runtime_agent_exit"),
          ),
        ).toHaveLength(0);
        expect(
          await db
            .select()
            .from(runtimeSignalReceipts)
            .where(eq(runtimeSignalReceipts.signalId, signalId)),
        ).toHaveLength(1);
        expect(runtimeMocks.sendRuntimeCommand).toHaveBeenCalledTimes(1);
      } finally {
        setTestDb(null);
      }
    },
  );

  it.each(
    (
      ["ack-first", "exit-first", "lost-ack", "lost-ack-without-exit", "expired-lease"] as const
    ).flatMap((order) => (["goal", "code"] as const).map((kind) => [order, kind] as const)),
  )(
    "preserves terminal cleanup when recycle is in flight: %s on a %s task",
    async (order, kind) => {
      const { scaffold, worker, effect } = await armValidatorRecycle();
      const authority = runtimeMocks.authority;
      if (!authority || !effect.spawnIncarnationId) throw new Error("missing recycle identity");
      // A closed owner's teardown owns the frozen execution.
      if (kind === "goal")
        await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, scaffold.taskId));
      const streamEpoch = crypto.randomUUID();
      await setRuntimeStateStream(db, authority.runtimeId, { epoch: streamEpoch, sequence: 0 });
      const exit = () =>
        handleRuntimeSignal(
          {
            type: "AgentExited",
            agentId: String(worker.id),
            executionGeneration: 7,
            spawnIncarnationId: effect.spawnIncarnationId ?? "missing",
            streamEpoch,
            stateSequence: 1,
            exitCode: 0,
            signal: null,
            exitReason: "stopped",
          },
          testSignalContext({
            runtimeId: authority.runtimeId,
            connectionId: authority.connectionId,
            sessionAuthority: authority,
            signalId: crypto.randomUUID(),
          }),
        );
      const close = () =>
        db.transaction((tx) =>
          runGuardedTerminalCommand(tx, {
            taskId: scaffold.taskId,
            commandId: `terminal-takeover:${effect.id}`,
            ingress: "browser",
            actionOwner: { ownerKind: "task", ownerId: null },
            proposal: {
              type: "close",
              fromPhase: "execute",
              closure: { outcome: "abandoned", cause: "user" },
            },
          }),
        );
      const connected = vi.mocked(isRuntimeConnected).mockReturnValue(true);
      const review = await import("@/server/engine/review");
      const quiescence = vi.spyOn(review, "handleTaskQuiescence");
      let dispatched = false;
      setTestDb(db);
      try {
        runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
          await runSendBoundary(args);
          if (args[4] === effect.id && !dispatched) {
            dispatched = true;
            await close();
            if (order !== "ack-first" && order !== "lost-ack-without-exit") await exit();
            if (order === "lost-ack" || order === "lost-ack-without-exit")
              throw new CommandAckLostError({
                runtimeId: authority.runtimeId,
                commandId: effect.id,
                commandType: "StopAgent",
                dispatchedAt: new Date(),
                message: "terminal takeover lost ACK",
              });
          }
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "missing",
            accepted: true,
          };
        });
        if (order === "expired-lease") {
          const [claimed] = await claimEffects(db, { effectIds: [effect.id], limit: 1 });
          if (!claimed) throw new Error("recycle lease missing");
          expect(await markDispatched(db, claimed)).toMatchObject({ outcome: "applied" });
          await close();
          // A crashed dispatcher leaves only the send marker, not process-absence proof.
          dispatched = true;
          // Oldest first: earlier tests in this file leave 30 s leases that a
          // slow run outlives, and the one-row recovery must pick this lease.
          await db
            .update(taskEffects)
            .set({ leaseExpiresAt: new Date(0) })
            .where(eq(taskEffects.id, effect.id));
          expect(await recoverExpiredEffectLeases(db, { limit: 1 })).toMatchObject({
            succeeded: 1,
          });
        }
        expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
          completed: order === "expired-lease" ? 0 : 1,
          ambiguous: 0,
        });
        if (order === "ack-first") await exit();
        expect(quiescence.mock.calls.length).toBe(0);
        expect(
          (
            await db.select().from(taskEffects).where(eq(taskEffects.taskId, scaffold.taskId))
          ).filter(
            (row) =>
              row.effectKind === "db_repair" &&
              JSON.stringify(row.payload).includes("runtime_agent_exit"),
          ),
        ).toHaveLength(0);
        expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject({
          executionGeneration: 7,
          turnIncarnationId: effect.spawnIncarnationId,
        });
        const cleanup = (
          await db.select().from(taskEffects).where(eq(taskEffects.taskId, scaffold.taskId))
        ).find((row) => row.effectKind === "worktree_cleanup" && row.target === String(worker.id));
        if (!cleanup) throw new Error("terminal cleanup missing");
        expect(await runEffectSweep(db, { effectIds: [cleanup.id], limit: 1 })).toMatchObject({
          completed: 1,
          ambiguous: 0,
        });
        expect(
          runtimeMocks.sendRuntimeCommand.mock.calls.some(
            ([, command]) =>
              command.type === "StopAgent" &&
              command.agentId === String(worker.id) &&
              command.keepWorktree === false,
          ),
        ).toBe(true);
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
        ).toBe("succeeded");
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, cleanup.id)))[0],
        ).toMatchObject({ state: "succeeded", lastError: null });
        expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject({
          executionGeneration: 7,
          worktreePath: "",
          validatorRecycleToken: (effect.payload as { validatorRecycleToken: string })
            .validatorRecycleToken,
          validatorRecycleStopConfirmedAt: null,
        });
        const now = new Date();
        const [occupancy] = (
          await db.execute<{ count: number }>(
            sql`SELECT ${runtimeReservationCountSql({ runtimeId: authority.runtimeId, dbNow: now })} AS count`,
          )
        ).rows;
        expect(occupancy?.count).toBe(0);
        expect(await isRuntimeQuiet(db, authority.runtimeId, now)).toBe(true);
      } finally {
        connected.mockRestore();
        quiescence.mockRestore();
        setTestDb(null);
      }
    },
  );

  it.each(["generation", "incarnation", "token"] as const)(
    "refuses stale recycle confirmation %s",
    async (field) => {
      const { worker, effect } = await armValidatorRecycle();
      const stale = {
        ...effect,
        ...(field === "generation" ? { executionGeneration: 6 } : {}),
        ...(field === "incarnation" ? { spawnIncarnationId: crypto.randomUUID() } : {}),
        ...(field === "token"
          ? { payload: { reason: "validator recycle", validatorRecycleToken: "stale" } }
          : {}),
      };
      expect(await confirmValidatorRecycleStop(db, stale)).toBe("not_applicable");
      const [owner] = await db.select().from(agents).where(eq(agents.id, worker.id));
      expect(owner?.executionGeneration).toBe(7);
      expect(owner?.validatorRecycleStopConfirmedAt).toBeNull();
    },
  );

  it("resumes a confirmed recycle continuation after a crash without resending StopAgent", async () => {
    const { worker, effect } = await armValidatorRecycle();
    expect(await confirmValidatorRecycleStop(db, effect)).toBe("confirmed");
    await db
      .update(taskEffects)
      .set({ state: "ambiguous", attemptState: "dispatched" })
      .where(eq(taskEffects.id, effect.id));
    expect(await settleLostRuntimeCommands(db, { effectId: effect.id, limit: 1 })).toBe(1);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
    ).toBe("pending");
    expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
      completed: 1,
    });
    expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
    expect(
      (await db.select().from(agents).where(eq(agents.id, worker.id)))[0]?.executionGeneration,
    ).toBe(8);
    expect(await settleLostRuntimeCommands(db, { effectId: effect.id, limit: 1 })).toBe(0);
  });

  it.each(["promotion", "interrupted", "workspace"] as const)(
    "recovers an expired dispatched recycle through its continuation: %s",
    async (mode) => {
      const { scaffold, worker, effect } = await armValidatorRecycle();
      if (mode !== "workspace") await seedVerifiedGitAgents(db, scaffold, [worker.id]);
      const result = mode === "workspace" ? null : await seedSubmittedResultV2(db, scaffold.taskId);
      const opened =
        result &&
        (await openRound(db, {
          target: {
            kind: "result",
            taskId: scaffold.taskId,
            resultId: result.resultId,
            attemptId: result.attemptId,
          },
          requester: { kind: "system", validatorOwnerTaskId: scaffold.taskId },
          passes: [{ assignment: "Review after the crashed recycle" }],
        }));
      const passId = opened?.validations[0]?.validationId;
      const authority = runtimeMocks.authority;
      if ((!passId && mode !== "workspace") || !authority || !effect.spawnIncarnationId)
        throw new Error("missing recycle recovery fixture");
      const capability =
        mode === "workspace" ? vi.mocked(runtimeHasCapability).mockReturnValue(true) : null;
      const connected =
        mode === "workspace" ? vi.mocked(isRuntimeConnected).mockReturnValue(true) : null;
      if (mode === "workspace") {
        await db.update(tasks).set({ kind: "goal" }).where(eq(tasks.id, scaffold.taskId));
        await db
          .update(projects)
          .set({ cleanupCommand: "cargo clean" })
          .where(eq(projects.id, scaffold.projectId));
        await db
          .update(agents)
          .set({ worktreePath: "/recycled-validator" })
          .where(eq(agents.id, worker.id));
        runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
          await runSendBoundary(args);
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck",
            commandId: args[4] ?? "missing",
            accepted: true,
          };
        });
      }
      const [claimed] = await claimEffects(db, { effectIds: [effect.id], limit: 1 });
      if (!claimed) throw new Error("recycle was not leased");
      expect(await markDispatched(db, claimed)).toMatchObject({ outcome: "applied" });
      const review = await import("@/server/engine/review");
      const rounds = await import("@/server/engine/validation-rounds");
      const workspace = await import("@/server/engine/workspace-clean");
      const quiescence = vi.spyOn(review, "handleTaskQuiescence");
      const promote = vi.spyOn(rounds, "promoteDeferredValidationPasses");
      const clean = vi.spyOn(workspace, "cleanWorkspaceIfRetired");
      setTestDb(db);
      try {
        const streamEpoch = crypto.randomUUID();
        const signalId = crypto.randomUUID();
        await setRuntimeStateStream(db, authority.runtimeId, { epoch: streamEpoch, sequence: 0 });
        await handleRuntimeSignal(
          {
            type: "AgentExited",
            agentId: String(worker.id),
            executionGeneration: 7,
            spawnIncarnationId: effect.spawnIncarnationId,
            streamEpoch,
            stateSequence: 1,
            exitCode: 0,
            signal: null,
            exitReason: "stopped",
          },
          testSignalContext({
            runtimeId: authority.runtimeId,
            connectionId: authority.connectionId,
            sessionAuthority: authority,
            signalId,
          }),
        );
        expect(quiescence).not.toHaveBeenCalled();
        expect(promote).not.toHaveBeenCalled();
        expect(clean).not.toHaveBeenCalled();
        // Worker loss after confirmation leaves the real dispatched lease expired.
        await db
          .update(taskEffects)
          .set({ leaseExpiresAt: new Date(0) })
          .where(eq(taskEffects.id, effect.id));
        expect(await recoverExpiredEffectLeases(db, { limit: 1 })).toMatchObject({
          inspected: 1,
          rearmed: 1,
          succeeded: 0,
          ambiguous: 0,
        });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0],
        ).toMatchObject({ state: "pending", leaseToken: null, attemptState: "dispatched" });
        expect(await completeEffect(db, claimed)).toMatchObject({ outcome: "lost_lease" });
        if (passId)
          expect(
            (await db.select().from(validations).where(eq(validations.id, passId)))[0]?.status,
          ).toBe("queued");
        expect(quiescence).not.toHaveBeenCalled();
        expect(promote).not.toHaveBeenCalled();
        expect(clean).not.toHaveBeenCalled();
        if (mode === "interrupted") {
          quiescence.mockRejectedValueOnce(new Error("interrupted recycle continuation"));
          expect(
            await runEffectSweep(db, {
              effectIds: [effect.id],
              limit: 1,
              now: await effectRetryClock(db, { effectIds: [effect.id] }),
            }),
          ).toMatchObject({ completed: 0, failed: 1 });
          expect(
            (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
          ).toBe("pending");
          expect(promote).not.toHaveBeenCalled();
          expect(clean).not.toHaveBeenCalled();
        }
        expect(
          await runEffectSweep(db, {
            effectIds: [effect.id],
            limit: 1,
            now: await effectRetryClock(db, { effectIds: [effect.id] }),
          }),
        ).toMatchObject({ claimed: 1, completed: 1, ambiguous: 0 });
        expect(
          (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0],
        ).toMatchObject({ state: "succeeded", attemptState: "acked" });
        expect(quiescence).toHaveBeenCalledTimes(mode === "interrupted" ? 2 : 1);
        expect(promote).toHaveBeenCalledExactlyOnceWith(db, worker.id);
        expect(clean).toHaveBeenCalledExactlyOnceWith(db, worker.id, {
          commandId: `${effect.id}:recycle-workspace-clean`,
        });
        expect(quiescence.mock.invocationCallOrder.at(-1)).toBeLessThan(
          promote.mock.invocationCallOrder[0] ?? 0,
        );
        expect(promote.mock.invocationCallOrder[0]).toBeLessThan(
          clean.mock.invocationCallOrder[0] ?? 0,
        );
        if (passId) {
          expect(
            (await db.select().from(validations).where(eq(validations.id, passId)))[0],
          ).toMatchObject({ status: "running", validatorExecutionGeneration: 8 });
          expect(
            await db
              .select()
              .from(pendingAgentInputs)
              .where(eq(pendingAgentInputs.notificationId, `validation:${passId}:assignment`)),
          ).toHaveLength(1);
        }
        expect(
          await db
            .select()
            .from(runtimeSignalReceipts)
            .where(eq(runtimeSignalReceipts.signalId, signalId)),
        ).toHaveLength(1);
        if (mode === "workspace") {
          expect(runtimeMocks.sendRuntimeCommand).toHaveBeenCalledTimes(1);
          expect(runtimeMocks.sendRuntimeCommand.mock.calls[0]?.[1]).toMatchObject({
            type: "CleanWorktree",
            worktreePath: "/recycled-validator",
          });
          expect(runtimeMocks.sendRuntimeCommand.mock.calls[0]?.[4]).toBe(
            `${effect.id}:recycle-workspace-clean`,
          );
          expect(
            (await db.select().from(agents).where(eq(agents.id, worker.id)))[0]?.workspaceCleanedAt,
          ).toBeInstanceOf(Date);
        } else expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
        expect(await settleLostRuntimeCommands(db, { effectId: effect.id, limit: 1 })).toBe(0);
        expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
          claimed: 0,
        });
        expect(promote).toHaveBeenCalledTimes(1);
        expect(clean).toHaveBeenCalledTimes(1);
      } finally {
        quiescence.mockRestore();
        promote.mockRestore();
        clean.mockRestore();
        capability?.mockRestore();
        connected?.mockRestore();
        setTestDb(null);
      }
    },
  );

  it("settles a conclusively lost recycle whose owner moved without mutating its replacement", async () => {
    const { worker, effect } = await armValidatorRecycle();
    await db
      .update(agents)
      .set({
        executionGeneration: 9,
        validatorRecycleToken: null,
      })
      .where(eq(agents.id, worker.id));
    await db
      .update(taskEffects)
      .set({
        state: "ambiguous",
        attemptState: "dispatched",
        dispatchConnectionSeq: 1,
        dispatchInstanceId: "old-instance",
        processAbsentAtSeq: 2,
        processAbsentInstanceId: "new-instance",
      })
      .where(eq(taskEffects.id, effect.id));
    expect(await settleLostRuntimeCommands(db, { effectId: effect.id, limit: 1 })).toBe(1);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]?.state,
    ).toBe("dead");
    expect((await db.select().from(agents).where(eq(agents.id, worker.id)))[0]).toMatchObject({
      executionGeneration: 9,
      validatorRecycleToken: null,
    });
    expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("confirms a recycle stop the runtime rejects as an unknown agent", async () => {
    const { worker, effect } = await armValidatorRecycle();
    rejectStopWith(`unknown agent: ${String(worker.id)}`);

    expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
      claimed: 1,
      completed: 1,
    });

    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled).toMatchObject({ state: "succeeded", attemptState: "acked" });
    const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
    // The process is provably gone, so the stop's own post-condition holds:
    // generation past the doomed incarnation, row terminal, gate released.
    expect(row?.validatorRecycleStopConfirmedAt).not.toBeNull();
    expect(row?.executionGeneration).toBe(8);
    expect(row).toMatchObject({ state: "unknown", pid: null, sessionId: null });
  });

  it("hands a deferred validation pass to the generation the recycle produced", async () => {
    const { scaffold, worker, effect } = await armValidatorRecycle();
    await seedVerifiedGitAgents(db, scaffold, [worker.id]);
    const result = await seedSubmittedResultV2(db, scaffold.taskId);
    const opened = await openRound(db, {
      target: {
        kind: "result",
        taskId: scaffold.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      },
      requester: { kind: "system", validatorOwnerTaskId: scaffold.taskId },
      passes: [{ assignment: "Review the submitted attempt" }],
    });
    const passId = opened.validations[0]?.validationId;
    if (!passId) throw new Error("round admitted no pass");
    const [deferred] = await db.select().from(validations).where(eq(validations.id, passId));
    expect(deferred).toMatchObject({ status: "queued", validatorExecutionGeneration: 0 });

    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "missing",
        accepted: true,
      };
    });
    expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
      claimed: 1,
      completed: 1,
    });

    const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
    expect(row?.executionGeneration).toBe(8);
    const [promoted] = await db.select().from(validations).where(eq(validations.id, passId));
    expect(promoted).toMatchObject({ status: "running", validatorExecutionGeneration: 8 });
    const [input] = await db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.notificationId, `validation:${passId}:assignment`));
    expect(input).toMatchObject({
      targetAgentId: worker.id,
      dispatchClaimedAt: null,
      deliveryAttemptId: null,
      sentSpawnIncarnationId: null,
    });
  });

  it.each([
    ["a live owner under another identity", "execution generation mismatch for agent 12"],
    [
      "a failure raised after the supervisor took the stop",
      "StopAgent 12: terminal publication timed out",
    ],
  ])("compensates a recycle stop rejected for %s, arming untouched", async (_case, ackError) => {
    const { worker, effect } = await armValidatorRecycle();
    rejectStopWith(ackError);

    expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
      claimed: 1,
      failed: 1,
    });

    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled?.state).toBe("dead");
    const [row] = await db.select().from(agents).where(eq(agents.id, worker.id));
    // Neither rejection proves the process is gone, so nothing about the row is
    // decided here. `sweepStrandedValidatorRecycleArmings` owns what comes next.
    expect(row?.validatorRecycleToken).not.toBeNull();
    expect(row?.validatorRecycleStopConfirmedAt).toBeNull();
    expect(row?.executionGeneration).toBe(7);
  });

  async function pauseStopFixture(state: "remembered" | "admitted" = "admitted") {
    const f = await insertRuntimeEffect("runtime_stop", "task paused by user");
    const ownerId = ulid();
    await db
      .update(taskEffects)
      .set({
        payload: {
          reason: "task paused by user",
          taskPause: { resumeOwnerId: ownerId, pauseEventId: ulid() },
        },
      })
      .where(eq(taskEffects.id, f.effect.id));
    await db.insert(taskAgentResumeOwners).values({
      id: ownerId,
      agentId: f.scaffold.coordinator.id,
      taskId: f.scaffold.taskId,
      runtimeId: f.runtime.runtimeId,
      mode: "continue",
      state,
      predecessorExecutionGeneration: 7,
      predecessorSpawnIncarnationId: f.effect.spawnIncarnationId,
      stopEffectId: f.effect.id,
      demandOrderId: ulid(),
      continueNotificationId: ulid(),
      ...(state === "admitted" ? { admittedAt: new Date(), admittedCommandId: ulid() } : {}),
    });
    await db
      .update(agents)
      .set({
        state: "working",
        pid: 4242,
        intentionalStopAt: new Date(),
        stopReason: "task_paused",
        restartAttempts: 2,
      })
      .where(eq(agents.id, f.scaffold.coordinator.id));
    return { ...f, ownerId };
  }

  it("retains a rejected pause stop without claiming absence or releasing capacity", async () => {
    const f = await pauseStopFixture();
    rejectStopWith("execution generation mismatch for agent");
    expect(await runEffectSweep(db, { effectIds: [f.effect.id], limit: 1 })).toMatchObject({
      ambiguous: 1,
      failed: 0,
    });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0],
    ).toMatchObject({ state: "ambiguous" });
    expect(
      (
        await db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, f.ownerId))
      )[0]?.stopProvenAt,
    ).toBeNull();
    expect(
      (await db.select().from(agents).where(eq(agents.id, f.scaffold.coordinator.id)))[0],
    ).toMatchObject({ state: "working", pid: 4242 });
  });

  it("keeps a resumed task's pause stop ambiguous after accepted ACK without releasing proof", async () => {
    const f = await pauseStopFixture();
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: f.effect.id,
        accepted: true,
      };
    });
    expect(await runEffectSweep(db, { effectIds: [f.effect.id], limit: 1 })).toMatchObject({
      ambiguous: 1,
      completed: 0,
    });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0],
    ).toMatchObject({ state: "ambiguous" });
    expect(
      (
        await db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, f.ownerId))
      )[0],
    ).toMatchObject({ state: "admitted", stopProvenAt: null });
    expect(
      (await db.select().from(agents).where(eq(agents.id, f.scaffold.coordinator.id)))[0],
    ).toMatchObject({ state: "working", pid: 4242, restartAttempts: 2 });
    expect(runtimeMocks.sendRuntimeCommand.mock.calls[0]?.[1]).toMatchObject({
      type: "StopAgent",
      keepWorktree: true,
      expectedExecutionGeneration: 7,
      expectedSpawnIncarnationId: f.effect.spawnIncarnationId,
    });
  });

  it("settles a pause stop from exact terminal notfound after pause flags clear", async () => {
    const f = await pauseStopFixture();
    const repeatedStopId = crypto.randomUUID();
    await db.insert(taskEffects).values({
      ...f.effect,
      id: repeatedStopId,
      originKey: `repeated-pause:${repeatedStopId}`,
      leaseToken: null,
      payload: {
        reason: "task paused by user",
        taskPause: { resumeOwnerId: f.ownerId, pauseEventId: ulid() },
      },
    });
    rejectStopWith(`unknown agent: ${String(f.scaffold.coordinator.id)}`);
    await runEffectSweep(db, { effectIds: [f.effect.id], limit: 1 });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, repeatedStopId)))[0]?.state,
    ).toBe("succeeded");
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0],
    ).toMatchObject({ state: "succeeded", attemptState: "acked" });
    expect(
      (
        await db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, f.ownerId))
      )[0]?.stopProvenAt,
    ).toBeInstanceOf(Date);
    expect(
      (await db.select().from(agents).where(eq(agents.id, f.scaffold.coordinator.id)))[0],
    ).toMatchObject({
      state: "unknown",
      pid: null,
      restartAttempts: 2,
      stopReason: "task_paused",
    });
  });

  it("treats late pause Idle as observation, and exact exit as proof without releasing assigned todos or quiescing", async () => {
    const f = await pauseStopFixture("remembered");
    const ambiguousStartId = crypto.randomUUID();
    await db.insert(taskEffects).values({
      ...f.effect,
      id: ambiguousStartId,
      originKey: `paused-start:${ambiguousStartId}`,
      effectKind: "runtime_spawn",
      state: "ambiguous",
      attemptState: "dispatched",
      dispatchedAt: new Date(),
      leaseToken: null,
      payload: {},
    });
    const todoId = ulid();
    await db.insert(todos).values({
      id: todoId,
      taskId: f.scaffold.taskId,
      seq: 991,
      content: "Keep assignment",
      kind: "assignment",
      targetType: "agent",
      targetAgentId: f.scaffold.coordinator.id,
    });
    const [beforeTask] = await db.select().from(tasks).where(eq(tasks.id, f.scaffold.taskId));
    const streamEpoch = crypto.randomUUID();
    await setRuntimeStateStream(db, f.runtime.runtimeId, { epoch: streamEpoch, sequence: 0 });
    const context = (authority = f.authority) =>
      testSignalContext({
        runtimeId: f.runtime.runtimeId,
        connectionId: authority.connectionId,
        sessionAuthority: authority,
        signalId: ulid(),
      });
    setTestDb(db);
    try {
      await handleRuntimeSignal(
        {
          type: "AgentStateChanged",
          agentId: String(f.scaffold.coordinator.id),
          executionGeneration: 7,
          spawnIncarnationId: f.effect.spawnIncarnationId ?? "missing",
          streamEpoch,
          stateSequence: 1,
          turnEpoch: 0,
          state: { newState: "idle" },
        },
        context(),
      );
      expect(
        (
          await db
            .select()
            .from(taskAgentResumeOwners)
            .where(eq(taskAgentResumeOwners.id, f.ownerId))
        )[0]?.stopProvenAt,
      ).toBeNull();
      const exit = {
        type: "AgentExited",
        agentId: String(f.scaffold.coordinator.id),
        executionGeneration: 7,
        spawnIncarnationId: f.effect.spawnIncarnationId ?? "missing",
        streamEpoch,
        stateSequence: 2,
        exitCode: 137,
        signal: null,
        exitReason: "error",
      } as const;
      const stop = async () =>
        (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0];
      const current = sessionAuthority(
        f.runtime.runtimeId,
        f.authority.connectionId,
        f.authority.activeConnectionSeq + 1,
      );
      await connectTestRuntime(db, f.runtime.runtimeId, { session: current });
      runtimeMocks.authority = current;
      // The execution and connection id match; only the session sequence changed.
      const outstanding = await stop();
      expect(outstanding).toMatchObject({ state: "pending" });
      await handleRuntimeSignal(exit, context());
      expect(await stop()).toEqual(outstanding);
      expect(
        (
          await db
            .select()
            .from(taskAgentResumeOwners)
            .where(eq(taskAgentResumeOwners.id, f.ownerId))
        )[0]?.stopProvenAt,
      ).toBeNull();
      const retained = await db.execute<{ id: number }>(
        runtimeCommittedAgentIdsSql({ runtimeId: f.runtime.runtimeId }),
      );
      expect(retained.rows.map((row) => row.id)).toContain(f.scaffold.coordinator.id);
      await handleRuntimeSignal(exit, context(current));
      expect(await stop()).toMatchObject({ state: "succeeded", attemptState: "acked" });
      expect(
        (
          await db
            .select()
            .from(taskAgentResumeOwners)
            .where(eq(taskAgentResumeOwners.id, f.ownerId))
        )[0]?.stopProvenAt,
      ).toBeInstanceOf(Date);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, ambiguousStartId)))[0],
      ).toMatchObject({ state: "dead", leaseToken: null });
      const physical = await db.execute<{ id: number }>(
        runtimeCommittedAgentIdsSql({ runtimeId: f.runtime.runtimeId }),
      );
      expect(physical.rows.map((row) => row.id)).not.toContain(f.scaffold.coordinator.id);
      expect((await db.select().from(todos).where(eq(todos.id, todoId)))[0]).toMatchObject({
        targetAgentId: f.scaffold.coordinator.id,
        completed: false,
      });
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, f.scaffold.taskId)))[0]?.quiescenceDueAt,
      ).toEqual(beforeTask?.quiescenceDueAt);
      expect(
        (await db.select().from(taskStates).where(eq(taskStates.taskId, f.scaffold.taskId)))[0]
          ?.phase,
      ).not.toBe("closed");
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(eq(taskEffects.taskId, f.scaffold.taskId), eq(taskEffects.effectKind, "db_repair")),
          ),
      ).toEqual([]);
      expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      setTestDb(null);
    }
  });

  it("re-stops a cancelled fork's late exact spawn while keeping it retired and outside resume", async () => {
    const f = await pauseStopFixture();
    await db.delete(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, f.ownerId));
    await db
      .update(taskEffects)
      .set({
        state: "ambiguous",
        attemptState: "dispatched",
        dispatchedAt: new Date(),
        payload: {
          reason: "task paused by user",
          taskPause: { cancelledForkRootAttemptId: ulid(), pauseEventId: ulid() },
        },
      })
      .where(eq(taskEffects.id, f.effect.id));
    await db
      .update(agents)
      .set({ state: "unknown", pid: null, stopReason: "retired" })
      .where(eq(agents.id, f.scaffold.coordinator.id));
    const streamEpoch = crypto.randomUUID();
    await setRuntimeStateStream(db, f.runtime.runtimeId, { epoch: streamEpoch, sequence: 0 });
    setTestDb(db);
    try {
      await handleRuntimeSignal(
        {
          type: "AgentSpawned",
          agentId: String(f.scaffold.coordinator.id),
          executionGeneration: 7,
          spawnIncarnationId: f.effect.spawnIncarnationId ?? "missing",
          streamEpoch,
          stateSequence: 1,
          turnEpoch: 0,
          pid: 777,
        },
        testSignalContext({
          runtimeId: f.runtime.runtimeId,
          connectionId: f.authority.connectionId,
          sessionAuthority: f.authority,
          signalId: ulid(),
        }),
      );
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0],
      ).toMatchObject({ state: "pending" });
      expect(
        (await db.select().from(agents).where(eq(agents.id, f.scaffold.coordinator.id)))[0],
      ).toMatchObject({ pid: 777, stopReason: "retired" });
      expect(
        await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.agentId, f.scaffold.coordinator.id)),
      ).toEqual([]);
      expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      setTestDb(null);
    }
  });

  async function launchingResumeFixture(kind: "runtime_spawn" | "runtime_wake" = "runtime_spawn") {
    const f = await insertRuntimeEffect(
      kind,
      "resume successor",
      "account",
      "running",
      kind === "runtime_wake" ? "worker" : "coordinator",
    );
    const ownerId = ulid();
    await db.insert(taskAgentResumeOwners).values({
      id: ownerId,
      agentId: f.agentId,
      taskId: f.scaffold.taskId,
      runtimeId: f.runtime.runtimeId,
      mode: "continue",
      state: "launching",
      predecessorExecutionGeneration: 6,
      predecessorSpawnIncarnationId: crypto.randomUUID(),
      stopProvenAt: new Date(),
      stopProofId: ulid(),
      demandOrderId: ulid(),
      continueNotificationId: ulid(),
      admittedAt: new Date(),
      admittedCommandId: ulid(),
      successorExecutionGeneration: 7,
      successorSpawnIncarnationId: f.effect.spawnIncarnationId,
      launchEffectId: f.effect.id,
    });
    return { ...f, ownerId };
  }

  it("releases a resume launch hold only from exact observed successor spawn", async () => {
    const f = await launchingResumeFixture();
    const streamEpoch = crypto.randomUUID();
    await setRuntimeStateStream(db, f.runtime.runtimeId, { epoch: streamEpoch, sequence: 0 });
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "missing",
        accepted: true,
      };
    });
    setTestDb(db);
    try {
      await handleRuntimeSignal(
        {
          type: "AgentSpawned",
          agentId: String(f.scaffold.coordinator.id),
          executionGeneration: 7,
          spawnIncarnationId: crypto.randomUUID(),
          streamEpoch,
          stateSequence: 1,
          turnEpoch: 0,
          pid: 777,
        },
        testSignalContext({
          runtimeId: f.runtime.runtimeId,
          connectionId: f.authority.connectionId,
          sessionAuthority: f.authority,
          signalId: ulid(),
        }),
      );
      expect(
        await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.id, f.ownerId)),
      ).toHaveLength(1);
      await handleRuntimeSignal(
        {
          type: "AgentSpawned",
          agentId: String(f.scaffold.coordinator.id),
          executionGeneration: 7,
          spawnIncarnationId: f.effect.spawnIncarnationId ?? "missing",
          streamEpoch,
          stateSequence: 2,
          turnEpoch: 0,
          pid: 777,
        },
        testSignalContext({
          runtimeId: f.runtime.runtimeId,
          connectionId: f.authority.connectionId,
          sessionAuthority: f.authority,
          signalId: ulid(),
        }),
      );
      expect(
        await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.id, f.ownerId)),
      ).toEqual([]);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0]?.state,
      ).toBe("succeeded");
    } finally {
      setTestDb(null);
    }
  });

  it.each([false, true])("fences a capped non-request wake (resume hold: %s)", async (hold) => {
    const f = hold
      ? await launchingResumeFixture("runtime_wake")
      : await insertRuntimeEffect("runtime_wake", "capped wake", "account", "running", "worker");
    await db
      .update(taskEffects)
      .set({
        payload: { reason: "resume successor", restartBudget: "charge" },
      })
      .where(eq(taskEffects.id, f.effect.id));
    await db
      .update(agents)
      .set({
        state: "unknown",
        pid: null,
        autoStartCount: AUTO_START_MAX,
      })
      .where(eq(agents.id, f.agentId));
    let wireSends = 0;
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await runSpawnDispatchBoundary(opts);
      wireSends++;
      return undefined;
    });
    expect(await runEffectSweep(db, { effectIds: [f.effect.id], limit: 1 })).toMatchObject({
      claimed: 1,
      failed: 1,
    });
    expect(wireSends).toBe(0);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0],
    ).toMatchObject({
      state: "dead",
      autoStartChargedAt: null,
    });
    expect((await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]).toMatchObject({
      state: "errored",
      errorType: "restart_loop",
      pid: null,
      autoStartCount: AUTO_START_MAX,
    });
    expect(
      await db
        .select()
        .from(events)
        .where(
          and(eq(events.taskId, f.scaffold.taskId), eq(events.eventType, "AutoRespawnRefused")),
        ),
    ).toMatchObject([{ payload: { limit: "auto_start_cap" } }]);
    expect(
      await db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.agentId, f.agentId)),
    ).toEqual([]);
    const notices = await db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, f.scaffold.coordinator.id),
          eq(pendingAgentInputs.kind, "worker_errored"),
        ),
      );
    expect(notices).toHaveLength(1);
    expect(notices[0]?.notificationId).toMatch(/^restart_loop:/);
  });

  it("settles permanent successor refusal and its resume hold atomically", async () => {
    const f = await launchingResumeFixture();
    expect(
      await runEffectSweep(db, {
        effectIds: [f.effect.id],
        limit: 1,
        handlers: {
          ...EFFECT_HANDLERS,
          runtime_spawn: () => ({ outcome: "compensated", error: "permanent launch refusal" }),
        },
      }),
    ).toMatchObject({ claimed: 1, failed: 1 });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0]?.state,
    ).toBe("dead");
    expect(
      await db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, f.ownerId)),
    ).toEqual([]);
  });

  it.each(["notfound", "exit", "spawn", "idle"] as const)(
    "settles an old retained pause stop from %s without touching a successor hold",
    async (proof) => {
      const f = await pauseStopFixture();
      await db.delete(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, f.ownerId));
      const successor = crypto.randomUUID();
      const successorOwnerId = ulid();
      const successorLaunchId = crypto.randomUUID();
      await db.insert(taskEffects).values({
        ...f.effect,
        id: successorLaunchId,
        originKey: `successor:${successorLaunchId}`,
        effectKind: "runtime_spawn",
        executionGeneration: 8,
        spawnIncarnationId: successor,
        state: "pending",
        leaseToken: null,
        payload: {},
      });
      await db.insert(taskAgentResumeOwners).values({
        id: successorOwnerId,
        agentId: f.scaffold.coordinator.id,
        taskId: f.scaffold.taskId,
        runtimeId: f.runtime.runtimeId,
        mode: "continue",
        state: "launching",
        predecessorExecutionGeneration: 7,
        predecessorSpawnIncarnationId: crypto.randomUUID(),
        stopProvenAt: new Date(),
        stopProofId: ulid(),
        demandOrderId: ulid(),
        continueNotificationId: ulid(),
        admittedAt: new Date(),
        admittedCommandId: ulid(),
        successorExecutionGeneration: 8,
        successorSpawnIncarnationId: successor,
        launchEffectId: successorLaunchId,
      });
      await db
        .update(agents)
        .set({
          executionGeneration: 8,
          turnIncarnationId: successor,
          state: "working",
          pid: 999,
          intentionalStopAt: null,
          stopReason: null,
        })
        .where(eq(agents.id, f.scaffold.coordinator.id));
      await db
        .update(taskStates)
        .set({ cycle: f.effect.originCycle + 1 })
        .where(eq(taskStates.taskId, f.scaffold.taskId));
      if (proof === "notfound") {
        rejectStopWith(`unknown agent: ${String(f.scaffold.coordinator.id)}`);
        await runEffectSweep(db, { effectIds: [f.effect.id], limit: 1 });
        expect(runtimeMocks.sendRuntimeCommand.mock.calls[0]?.[1]).toMatchObject({
          expectedExecutionGeneration: 7,
          expectedSpawnIncarnationId: f.effect.spawnIncarnationId,
          keepWorktree: true,
        });
      } else {
        const streamEpoch = crypto.randomUUID();
        await setRuntimeStateStream(db, f.runtime.runtimeId, { epoch: streamEpoch, sequence: 0 });
        setTestDb(db);
        try {
          await handleRuntimeSignal(
            {
              ...(proof === "spawn"
                ? { type: "AgentSpawned" as const, pid: 777, turnEpoch: 0 }
                : proof === "idle"
                  ? {
                      type: "AgentStateChanged" as const,
                      state: { newState: "idle" },
                      turnEpoch: 0,
                    }
                  : {
                      type: "AgentExited" as const,
                      exitCode: 0,
                      signal: null,
                      exitReason: "stopped" as const,
                    }),
              agentId: String(f.scaffold.coordinator.id),
              executionGeneration: 7,
              spawnIncarnationId: f.effect.spawnIncarnationId ?? "missing",
              streamEpoch,
              stateSequence: 1,
            },
            testSignalContext({
              runtimeId: f.runtime.runtimeId,
              connectionId: f.authority.connectionId,
              sessionAuthority: f.authority,
              signalId: ulid(),
            }),
          );
        } finally {
          setTestDb(null);
        }
      }
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0]?.state,
      ).toBe(proof === "spawn" || proof === "idle" ? "pending" : "succeeded");
      expect(
        (await db.select().from(agents).where(eq(agents.id, f.scaffold.coordinator.id)))[0],
      ).toMatchObject({
        executionGeneration: 8,
        turnIncarnationId: successor,
        pid: 999,
        state: "working",
        stopReason: null,
      });
      expect(
        await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.id, successorOwnerId)),
      ).toHaveLength(1);
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, successorLaunchId)))[0]
          ?.state,
      ).toBe("pending");
    },
  );

  it("keeps pause stop proof and logical retry/dream markers across socket close", async () => {
    const f = await pauseStopFixture();
    const retryNotBefore = new Date(Date.now() + 60_000);
    const dreamingQueuedAt = new Date();
    await db
      .update(agents)
      .set({
        retryNotBefore,
        retryReason: "network",
        dreamingQueuedAt,
        resumeNudgePending: false,
      })
      .where(eq(agents.id, f.scaffold.coordinator.id));
    setTestDb(db);
    try {
      await runtimeSignals.handleRuntimeSocketClosed(f.runtime.runtimeId, f.authority);
      expect(
        (
          await db
            .select()
            .from(taskAgentResumeOwners)
            .where(eq(taskAgentResumeOwners.id, f.ownerId))
        )[0]?.stopProvenAt,
      ).toBeNull();
      expect(
        (await db.select().from(agents).where(eq(agents.id, f.scaffold.coordinator.id)))[0],
      ).toMatchObject({
        retryNotBefore,
        retryReason: "network",
        dreamingQueuedAt,
        resumeNudgePending: false,
      });
      expect(
        (await db.select().from(taskEffects).where(eq(taskEffects.id, f.effect.id)))[0]?.state,
      ).toBe("pending");
    } finally {
      setTestDb(null);
    }
  });

  it("runs task resume repair socket-free and waits uncharged for exact predecessor proof", async () => {
    const f = await pauseStopFixture();
    const repairId = ulid();
    await db.insert(taskEffects).values({
      id: repairId,
      taskId: f.scaffold.taskId,
      effectKind: "db_repair",
      target: String(f.scaffold.coordinator.id),
      originCycle: f.effect.originCycle,
      originKey: `task_pause_resume:${f.ownerId}:${ulid()}`,
      payload: {
        repairKey: `task_pause_resume:${f.ownerId}`,
        taskPauseResume: { resumeOwnerId: f.ownerId },
      },
    });
    expect(
      await runEffectSweep(db, { lane: "db", effectIds: [repairId], localSessions: [], limit: 1 }),
    ).toMatchObject({ claimed: 1, failed: 0, completed: 0 });
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, repairId)))[0],
    ).toMatchObject({ state: "pending", retryAttempts: 0, dispatchedAt: null });
    expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it.each(["before", "fence"] as const)(
    "preserves stop demand uncharged when its %s policy contends",
    async (mode) => {
      const { effect, authority } = await insertRuntimeEffect("runtime_stop", "contention");
      if (mode === "fence")
        await db
          .update(taskEffects)
          .set({ payload: { reason: "contention", manualReplacement: { commandId: ulid() } } })
          .where(eq(taskEffects.id, effect.id));
      const busy = Object.assign(new Error("canceling statement due to lock timeout"), {
        code: "55P03",
      });
      const held = vi.spyOn(authority, "assertHeld").mockRejectedValueOnce(busy);
      let sends = 0;
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        await runSendBoundary(args, () => {
          sends++;
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: effect.id,
          accepted: true,
        };
      });
      try {
        const result = await runEffectSweep(db, { effectIds: [effect.id], limit: 1 });
        expect(result).toMatchObject({ claimed: 1, failed: 0, ambiguous: 0, lostLease: 0 });
        expect(sends).toBe(0);
        const [pending] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
        expect(pending).toMatchObject({
          state: "pending",
          attempts: 0,
          retryAttempts: 0,
          dispatchedAt: null,
        });
      } finally {
        held.mockRestore();
      }
    },
  );

  it.each(["ack loss", "no-send"] as const)(
    "distinguishes stop dispatch failure: %s",
    async (mode) => {
      const { effect } = await insertRuntimeEffect("runtime_stop", "lost ACK");
      let sends = 0;
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        if (mode === "no-send") throw new CommandNotDispatchedError("private transport diagnostic");
        await runSendBoundary(args, () => {
          sends++;
        });
        throw new CommandAckLostError({
          runtimeId: args[0],
          commandId: args[4] ?? effect.id,
          commandType: "StopAgent",
          dispatchedAt: new Date(),
          message: "private transport diagnostic",
        });
      });
      expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
        claimed: 1,
        ambiguous: mode === "ack loss" ? 1 : 0,
        failed: mode === "ack loss" ? 0 : 1,
      });
      expect(sends).toBe(mode === "ack loss" ? 1 : 0);
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(settled).toMatchObject(
        mode === "ack loss"
          ? {
              state: "ambiguous",
              ambiguityDetail: {
                summary: "Runtime command acknowledgement was lost; execution is uncertain",
              },
            }
          : {
              state: "pending",
              attemptState: "claimed",
              lastError: "Runtime command was not dispatched",
            },
      );
    },
  );

  it("retains stop ambiguity when contention follows the actual socket invocation", async () => {
    const { effect } = await insertRuntimeEffect("runtime_stop", "post-send contention");
    let sends = 0;
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sends++;
      });
      throw Object.assign(new Error("lock timeout after send"), { code: "55P03" });
    });
    const result = await runEffectSweep(db, { effectIds: [effect.id], limit: 1 });
    expect(sends).toBe(1);
    expect(result).toMatchObject({ claimed: 1, ambiguous: 1, failed: 0 });
    const [row] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(row).toMatchObject({ state: "ambiguous", attempts: 1 });
  });

  it.each(["validator recycle", "Validation cancelled."])(
    "dispatches and settles the generation-fenced runtime_stop for %s",
    async (reason) => {
      const { effect, authority } = await insertRuntimeEffect("runtime_stop", reason);
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        await runSendBoundary(args);
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: effect.id,
          accepted: true,
        };
      });

      const result = await runEffectSweep(db, { kinds: ["runtime_stop"], limit: 1 });

      expect(result).toMatchObject({ claimed: 1, completed: 1, notImplemented: 0 });
      expect(runtimeMocks.sendRuntimeCommand).toHaveBeenCalledWith(
        effect.runtimeId,
        {
          type: "StopAgent",
          agentId: effect.agentId,
          reason,
          keepWorktree: true,
          expectedExecutionGeneration: 7,
          expectedSpawnIncarnationId: effect.spawnIncarnationId,
        },
        undefined,
        authority,
        effect.id,
        expect.any(Function),
        undefined,
      );
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(settled).toMatchObject({ state: "succeeded", attemptState: "acked" });
    },
  );

  it.each(["matching owner", "already exited"])(
    "confirms an unknown terminal stop for its %s",
    async (ownerState) => {
      const { effect, scaffold } = await insertRuntimeEffect(
        "runtime_stop",
        "terminal abandoned",
        "account",
        "cancelled",
      );
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        await runSendBoundary(args);
        if (ownerState === "already exited") {
          await db
            .update(agents)
            .set({ state: "unknown", pid: null })
            .where(eq(agents.id, scaffold.coordinator.id));
        }
        throw new CommandAckRejectedError(
          args[4] ?? "missing",
          `unknown agent: ${String(scaffold.coordinator.id)}`,
        );
      });

      expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      expect(runtimeMocks.sendRuntimeCommand).toHaveBeenCalledTimes(1);
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(settled).toMatchObject({ state: "succeeded", attemptState: "acked" });
    },
  );

  it.each(["runtime", "generation", "incarnation"])(
    "refuses an unknown terminal stop after its %s owner changes",
    async (changedOwner) => {
      const { effect, scaffold } = await insertRuntimeEffect(
        "runtime_stop",
        "terminal abandoned",
        "account",
        "cancelled",
      );
      const replacement = await createTestRuntime(db, {
        accountId: scaffold.accountId,
      });
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        await runSendBoundary(args);
        await db
          .update(agents)
          .set(
            changedOwner === "runtime"
              ? { runtimeId: replacement.runtimeId }
              : changedOwner === "generation"
                ? { executionGeneration: 8 }
                : { turnIncarnationId: crypto.randomUUID() },
          )
          .where(eq(agents.id, scaffold.coordinator.id));
        throw new CommandAckRejectedError(
          args[4] ?? "missing",
          `unknown agent: ${String(scaffold.coordinator.id)}`,
        );
      });

      expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
        claimed: 1,
        failed: 1,
      });
      expect(runtimeMocks.sendRuntimeCommand).toHaveBeenCalledTimes(1);
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(settled?.state).toBe("dead");
      expect(settled?.lastError).toBe("Internal server error");
    },
  );

  it("confirms a live task's ordinary stop the runtime rejects as an unknown agent", async () => {
    const { effect, scaffold } = await insertRuntimeEffect("runtime_stop", "user stop");
    rejectStopWith(`unknown agent: ${String(scaffold.coordinator.id)}`);

    expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
      claimed: 1,
      completed: 1,
    });
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled).toMatchObject({ state: "succeeded", attemptState: "acked" });
  });

  it.each(["unknown agent: 999999", "unknown agent", "execution generation mismatch"])(
    "keeps failing a stop rejected with a non-exact absence ACK: %s",
    async (ackError) => {
      const { effect } = await insertRuntimeEffect("runtime_stop", "user stop");
      rejectStopWith(ackError);

      expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
        claimed: 1,
        failed: 1,
      });
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(settled).toMatchObject({ state: "dead" });
    },
  );

  it("confirms a goal freeze from an unknown-agent ACK with no exit event", async () => {
    const { effect, scaffold } = await insertRuntimeEffect("runtime_stop", "goal freeze");
    const freezeToken = crypto.randomUUID();
    await db
      .update(agents)
      .set({ state: "working", pid: 4242, goalAcceptanceFreezeToken: freezeToken })
      .where(eq(agents.id, scaffold.coordinator.id));
    await db
      .update(taskEffects)
      .set({
        payload: { reason: "goal acceptance freeze", goalAcceptanceFreezeToken: freezeToken },
      })
      .where(eq(taskEffects.id, effect.id));
    rejectStopWith(`unknown agent: ${String(scaffold.coordinator.id)}`);
    const publish = vi.spyOn(entityPublication, "publishTaskEntityMutationFrame");
    try {
      expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
        claimed: 1,
        completed: 1,
      });
      // The projected process loss reaches the cached task entity's agent part.
      expect(
        publish.mock.calls.some(([, frame]) => {
          const change = entityPublication.taskEntityChangeFrameFromMutation(frame);
          return (
            change.taskId === scaffold.taskId &&
            (change.agentPatch !== undefined || change.lazySlices.includes("agents"))
          );
        }),
      ).toBe(true);
    } finally {
      publish.mockRestore();
    }
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled).toMatchObject({ state: "succeeded", attemptState: "acked" });
    const exits = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.agentId, scaffold.coordinator.id),
          eq(events.eventType, "AgentLifecycleExited"),
        ),
      );
    expect(exits).toEqual([]);
    const [coordinator] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    expect(coordinator).toMatchObject({ state: "unknown", pid: null });
    expect(coordinator?.goalAcceptanceFreezeStopConfirmedAt).toBeInstanceOf(Date);
  });

  it.each(["runtime_stop", "runtime_spawn"] as const)(
    "kills a stale %s before routing when a same-generation replacement is installed",
    async (kind) => {
      const { effect } = await insertRuntimeEffect(kind, "stale before routing");
      const replacementIncarnation = crypto.randomUUID();
      await db
        .update(agents)
        .set({ turnIncarnationId: replacementIncarnation })
        .where(eq(agents.id, Number(effect.agentId)));

      const result = await runEffectSweep(db, { effectIds: [effect.id], limit: 1 });

      expect(result).toMatchObject({ claimed: 1, failed: 1 });
      expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
      expect(runtimeMocks.respawnAgent).not.toHaveBeenCalled();
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(settled).toMatchObject({ state: "dead", attemptState: "claimed" });
    },
  );

  it("fails a legacy runtime_stop with missing incarnation closed before routing", async () => {
    const { effect } = await insertRuntimeEffect("runtime_stop", "missing incarnation");
    await db
      .update(taskEffects)
      .set({ spawnIncarnationId: null })
      .where(eq(taskEffects.id, effect.id));

    const result = await runEffectSweep(db, { effectIds: [effect.id], limit: 1 });

    expect(result).toMatchObject({ claimed: 1, failed: 1 });
    expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled).toMatchObject({ state: "dead", attemptState: "claimed" });
  });

  it("refuses the send boundary when a same-generation replacement wins after routing", async () => {
    const { effect } = await insertRuntimeEffect("runtime_stop", "replacement at send boundary");
    const replacementIncarnation = crypto.randomUUID();
    let wireSent = false;
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await db
        .update(agents)
        .set({ turnIncarnationId: replacementIncarnation })
        .where(eq(agents.id, Number(effect.agentId)));
      await runSendBoundary(args, () => {
        wireSent = true;
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: effect.id,
        accepted: true,
      };
    });

    const result = await runEffectSweep(db, { effectIds: [effect.id], limit: 1 });

    expect(result).toMatchObject({ claimed: 1, failed: 1 });
    expect(wireSent).toBe(false);
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled).toMatchObject({
      state: "dead",
      attemptState: "claimed",
      lastError: "runtime_stop owner or eligibility changed before dispatch",
    });
  });

  it("refuses the fenced send boundary after runtime-session takeover", async () => {
    const { effect } = await insertRuntimeEffect("runtime_stop", "takeover at send boundary");
    let wireSent = false;
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await db
        .update(runtimes)
        .set({ activeConnectionId: crypto.randomUUID(), activeConnectionSeq: 2 })
        .where(eq(runtimes.id, effect.runtimeId ?? ""));
      await runSendBoundary(args, () => {
        wireSent = true;
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: effect.id,
        accepted: true,
      };
    });

    const result = await runEffectSweep(db, { effectIds: [effect.id], limit: 1 });

    expect(result).toMatchObject({ claimed: 1, failed: 1 });
    expect(wireSent).toBe(false);
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled).toMatchObject({
      state: "pending",
      attemptState: "claimed",
      lastError: "Runtime session was superseded",
    });
  });

  it("keeps an authority-less runtime_spawn pending without calling respawn", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "no-authority");
    runtimeMocks.authority = null;

    const outcome = await dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(effect));

    expect(outcome).toBe("retryable");
    expect(runtimeMocks.respawnAgent).not.toHaveBeenCalled();
    const [persisted] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(persisted).toMatchObject({ state: "pending", attemptState: "claimed" });
    expect(persisted?.dispatchedAt).toBeNull();
  });

  it("preserves the exact runtime_spawn when a same-cycle projection advances revision", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "advanced-revision");
    await db
      .update(taskStates)
      .set({ lifecycleVersion: effect.originCycle + 1 })
      .where(eq(taskStates.taskId, effect.taskId));
    runtimeMocks.respawnAgent.mockResolvedValue(undefined);

    const result = await runEffectSweep(db, {
      kinds: ["runtime_spawn"],
      effectIds: [effect.id],
      limit: 1,
    });

    expect(runtimeMocks.respawnAgent).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ claimed: 1, ambiguous: 1 });
    const [persisted] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(persisted?.state).toBe("ambiguous");
  });

  it("re-arms a disconnect proven before send, even after the boundary marker", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "disconnect-before-send");
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await opts.beforeSpawnDispatch?.();
      throw new SessionSupersededError("socket replaced before ws.send");
    });

    const outcome = await dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(effect));

    expect(outcome).toBe("retryable");
    const [persisted] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(persisted).toMatchObject({ state: "pending", attemptState: "claimed" });
    expect(persisted?.dispatchedAt).toBeNull();
  });

  it("re-arms a send refused by an ended scheduler wakeup lease instead of compensating", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "wakeup-lease-lost");
    const [before] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, Number(effect.agentId)));
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await opts.beforeSpawnDispatch?.();
      throw new WakeupLeaseLostError(effect.runtimeId ?? "runtime");
    });

    const outcome = await dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(effect));

    expect(outcome).toBe("retryable");
    const [persisted] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(persisted).toMatchObject({ state: "pending", attemptState: "claimed" });
    expect(persisted?.dispatchedAt).toBeNull();
    const [owner] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, Number(effect.agentId)));
    expect(owner).toMatchObject({
      state: before?.state,
      errorType: before?.errorType,
      restartAttempts: before?.restartAttempts,
    });
  });

  it("re-arms a first start when runtime authority changes before admission", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "first-start-before-admission");
    const armed = await makeLifecycleOwnedFirstStart(effect, { schedulerClaim: true });
    runtimeMocks.respawnAgent.mockRejectedValue(
      new SessionSupersededError("runtime authority changed before first-start admission"),
    );

    const result = await runEffectSweep(db, { effectIds: [armed.id], limit: 1 });

    expect(result).toMatchObject({ claimed: 1, failed: 1, lostLease: 0 });
    const [owner] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, Number(effect.agentId)));
    const [persisted] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(owner).toMatchObject({ state: "unknown", pid: null });
    expect(persisted).toMatchObject({ state: "pending", attemptState: "claimed" });
    expect(persisted?.dispatchedAt).toBeNull();
  });

  it("terminalizes a cancelled first start before admission without touching its process owner", async () => {
    const { effect, scaffold } = await insertRuntimeEffect(
      "runtime_spawn",
      "first-start-cancel-before-admission",
    );
    const armed = await makeLifecycleOwnedFirstStart(effect, { schedulerClaim: true });
    const [beforeOwner] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));

    await claimTaskCloseTransition(db, scaffold.taskId, {
      commandId: `test:cancel-before-admission:${armed.id}`,
      ingress: "browser",
      status: "cancelled",
      cause: "user",
    });
    const result = await runEffectSweep(db, { effectIds: [armed.id], limit: 1 });

    expect(result).toMatchObject({ claimed: 1, failed: 1, lostLease: 0 });
    expect(runtimeMocks.respawnAgent).not.toHaveBeenCalled();
    const [afterOwner] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    expect(afterOwner).toEqual(beforeOwner);
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id));
    expect(settled).toMatchObject({ state: "dead", attemptState: "claimed", dispatchedAt: null });
  });

  it.each(["first start", "recovery child"] as const)(
    "waits uncharged after a post-marker contention for %s",
    async (kind) => {
      const { effect, scaffold } = await insertRuntimeEffect("runtime_spawn", "contention");
      const child =
        kind === "first start"
          ? await makeLifecycleOwnedFirstStart(effect, { schedulerClaim: true })
          : (
              await db
                .update(taskEffects)
                .set({
                  payload: {
                    requestId: ulid(),
                    recoveryRequestId: ulid(),
                    restartBudget: "charge",
                  },
                })
                .where(eq(taskEffects.id, effect.id))
                .returning()
            )[0];
      if (!child) throw new Error("missing child");
      await db
        .update(agents)
        .set({
          pid: null,
          state: "unknown",
          autoStartCount: 2,
        })
        .where(eq(agents.id, scaffold.coordinator.id));
      let sends = 0;
      runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
        await opts.beforeSpawnDispatch?.();
        await opts.spawnDispatchFenceForLaunch?.(
          () => {
            sends++;
          },
          {
            initialPrompt: "test",
            sessionId: undefined,
            sessionProvisional: false,
            sessionResumePolicy: "required",
            fingerprint: {
              version: 1,
              audience: "coordinator",
              agentConfig: { type: "claude", model: "opus", effort: null },
            },
            guardrailPolicy: { commandPrefixes: [], commandLabels: [] },
            spawnIncarnationId: child.spawnIncarnationId ?? "missing",
          },
        );
        return undefined;
      });
      const first = await runEffectSweep(db, {
        effectIds: [child.id],
        limit: 1,
        afterRuntimeDispatchMarked: () =>
          Promise.reject(
            Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" }),
          ),
      });
      expect(first).toMatchObject({ claimed: 1, failed: 0, ambiguous: 0, lostLease: 0 });
      expect(sends).toBe(0);
      const [waiting] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
      expect(waiting).toMatchObject({
        state: "pending",
        attempts: 0,
        retryAttempts: 0,
        retryFirstFailedAt: null,
        dispatchedAt: null,
        autoStartChargedAt: null,
        payload: child.payload,
      });
      const [owner] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
      expect(owner).toMatchObject({ state: "unknown", autoStartCount: 2 });
      if (!waiting) throw new Error("missing waiting child");
      await runEffectSweep(db, { effectIds: [child.id], limit: 1, now: waiting.availableAt });
      expect(sends).toBe(1);
      const [sent] = await db.select().from(taskEffects).where(eq(taskEffects.id, child.id));
      expect(sent).toMatchObject({
        attempts: 1,
        state: "ambiguous",
        payload: child.payload,
        executionGeneration: child.executionGeneration,
        spawnIncarnationId: child.spawnIncarnationId,
      });
      const [after] = await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id));
      expect(after?.autoStartCount).toBe(kind === "recovery child" ? 3 : 2);
    },
  );

  it("reprepares the same recovery child when promotion wins before dispatch", async () => {
    const { effect, scaffold } = await insertRuntimeEffect("runtime_spawn", "session-promotion");
    const [recoveryEffect] = await db
      .update(taskEffects)
      .set({
        payload: {
          requestId: ulid(),
          recoveryRequestId: ulid(),
          restartBudget: "charge",
        },
      })
      .where(eq(taskEffects.id, effect.id))
      .returning();
    if (!recoveryEffect) throw new Error("missing recovery spawn effect");
    await db
      .update(agents)
      .set({
        state: "errored",
        stoppedAt: new Date(0),
        runningSince: null,
        sessionId: "candidate-session",
        sessionProvisional: true,
        promptSnapshot: "prompt",
        promptSnapshotFingerprint: {
          version: 1,
          audience: "coordinator",
          agentConfig: { type: "claude", model: "opus", effort: null },
        },
      })
      .where(eq(agents.id, scaffold.coordinator.id));
    let sends = 0;
    let preparations = 0;
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      preparations += 1;
      await opts.beforeSpawnDispatch?.();
      if (preparations === 1) {
        await db
          .update(agents)
          .set({ sessionProvisional: false })
          .where(eq(agents.id, scaffold.coordinator.id));
      }
      const provisional = preparations === 1;
      await opts.spawnDispatchFenceForLaunch?.(
        () => {
          sends += 1;
        },
        {
          initialPrompt: "prompt",
          sessionId: "candidate-session",
          sessionProvisional: provisional,
          sessionResumePolicy: provisional ? "provisional" : "required",
          fingerprint: {
            version: 1,
            audience: "coordinator",
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
          guardrailPolicy: { commandPrefixes: [], commandLabels: [] },
          spawnIncarnationId: recoveryEffect.spawnIncarnationId ?? "missing",
        },
      );
      return undefined;
    });

    const [before] = await db
      .select({
        state: agents.state,
        stoppedAt: agents.stoppedAt,
        autoStartCount: agents.autoStartCount,
        executionGeneration: agents.executionGeneration,
        turnIncarnationId: agents.turnIncarnationId,
      })
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));

    const outcome = await dispatchArmedRuntimeSpawn(
      db,
      runtimeSpawnAttemptFromEffect(recoveryEffect),
    );

    expect(outcome).toBe("accepted_unsettled");
    expect(sends).toBe(1);
    expect(preparations).toBe(2);
    const [persisted] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, recoveryEffect.id));
    expect(persisted).toMatchObject({
      id: recoveryEffect.id,
      state: "ambiguous",
      attemptState: "dispatched",
      executionGeneration: recoveryEffect.executionGeneration,
      spawnIncarnationId: recoveryEffect.spawnIncarnationId,
      payload: recoveryEffect.payload,
    });
    expect(persisted?.dispatchedAt).not.toBeNull();
    const [afterSend] = await db
      .select({
        state: agents.state,
        stoppedAt: agents.stoppedAt,
        autoStartCount: agents.autoStartCount,
        executionGeneration: agents.executionGeneration,
        turnIncarnationId: agents.turnIncarnationId,
      })
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    const attempts = runtimeMocks.respawnAgent.mock.calls.map(([, , opts]) => opts.spawnAttempt);
    expect(attempts[0]).toMatchObject({ restartBudget: "charge" });
    expect(attempts[1]).toEqual(attempts[0]);
    expect(afterSend).toEqual({
      ...before,
      autoStartCount: (before?.autoStartCount ?? 0) + 1,
    });
  });

  it("restores a provisional first-start owner after a selected socket refuses send", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "first-start-no-send");
    const armed = await makeLifecycleOwnedFirstStart(effect);
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await opts.beforeSpawnDispatch?.();
      throw new SessionSupersededError("socket replaced before ws.send");
    });

    const outcome = await dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(armed));

    expect(outcome).toBe("retryable");
    const [owner] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, Number(effect.agentId)));
    const [persisted] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(owner).toMatchObject({ state: "unknown", pid: null });
    expect(persisted).toMatchObject({ state: "pending", attemptState: "claimed" });
    expect(persisted?.dispatchedAt).toBeNull();
  });

  it("terminalizes a first start cancelled after its durable marker but before send", async () => {
    const { effect, scaffold } = await insertRuntimeEffect(
      "runtime_spawn",
      "first-start-cancel-before-send",
    );
    const armed = await makeLifecycleOwnedFirstStart(effect, { schedulerClaim: true });
    const [beforeOwner] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    let sent = false;
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await opts.beforeSpawnDispatch?.();
      await opts.spawnDispatchFenceForLaunch?.(
        () => {
          sent = true;
        },
        {
          initialPrompt: "test",
          sessionId: undefined,
          sessionProvisional: false,
          sessionResumePolicy: "required",
          fingerprint: {
            version: 1,
            audience: "coordinator",
            agentConfig: { type: "claude", model: "opus", effort: null },
          },
          guardrailPolicy: { commandPrefixes: [], commandLabels: [] },
          spawnIncarnationId: armed.spawnIncarnationId ?? "missing",
        },
      );
      throw new Error("closed first start reached the send continuation");
    });

    const result = await runEffectSweep(db, {
      effectIds: [armed.id],
      limit: 1,
      afterRuntimeDispatchMarked: async () => {
        await claimTaskCloseTransition(db, scaffold.taskId, {
          commandId: `test:cancel-before-send:${armed.id}`,
          ingress: "browser",
          status: "cancelled",
          cause: "user",
        });
      },
    });

    expect(result).toMatchObject({ claimed: 1, completed: 1, failed: 0, lostLease: 0 });
    expect(sent).toBe(false);
    const [afterOwner] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    expect(afterOwner).toEqual(beforeOwner);
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id));
    expect(settled).toMatchObject({ state: "dead", attemptState: "dispatched" });
    expect(settled?.dispatchedAt).not.toBeNull();

    const [closed] = await db
      .select({ phase: taskStates.phase, outcome: taskStates.outcome })
      .from(taskStates)
      .where(eq(taskStates.taskId, scaffold.taskId));
    expect(closed).toEqual({ phase: "closed", outcome: "abandoned" });
  });

  it("holds a retry's runtime input behind an accepted wake and releases it when AgentSpawned commits", async () => {
    const { effect, scaffold, runtime, authority } = await insertRuntimeEffect(
      "runtime_input",
      "continue after retry",
    );
    // The retry's wake was ACK-accepted; its AgentSpawned still waits on a lane.
    await db
      .update(agents)
      .set({
        state: "unknown",
        pid: null,
        runtimeSpawnAcceptedIncarnationId: effect.spawnIncarnationId,
        runtimeSpawnAcceptedConnectionSeq: 1,
        runtimeSpawnTerminalIncarnationId: null,
      })
      .where(eq(agents.id, scaffold.coordinator.id));
    const sent: string[] = [];
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sent.push(args[1].type);
      });
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? effect.id,
        accepted: true,
      };
    });
    expect(
      await runEffectSweep(db, { effectIds: [effect.id], kinds: ["runtime_input"], limit: 1 }),
    ).toMatchObject({ claimed: 1, completed: 0, failed: 0, ambiguous: 0, lostLease: 0 });
    expect(sent).toEqual([]);
    const held = (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0];
    expect(held).toMatchObject({ state: "pending", dispatchedAt: null, retryNotBefore: null });

    const streamEpoch = crypto.randomUUID();
    await setRuntimeStateStream(db, runtime.runtimeId, { epoch: streamEpoch, sequence: 0 });
    setTestDb(db);
    await handleRuntimeSignal(
      {
        type: "AgentSpawned",
        agentId: String(scaffold.coordinator.id),
        executionGeneration: 7,
        spawnIncarnationId: effect.spawnIncarnationId ?? "missing",
        streamEpoch,
        stateSequence: 1,
        turnEpoch: 0,
        pid: 777,
      },
      testSignalContext({
        runtimeId: runtime.runtimeId,
        connectionId: authority.connectionId,
        sessionAuthority: authority,
        signalId: ulid(),
      }),
    );
    // The committed AgentSpawned releases the held input without waiting for its re-arm.
    expect(sent).toEqual(["SendInput"]);
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0],
    ).toMatchObject({
      state: "succeeded",
    });
  });

  it("does not hold runtime input for a terminal pid-null incarnation", async () => {
    const { effect, scaffold } = await insertRuntimeEffect("runtime_input", "continue");
    await db
      .update(agents)
      .set({ pid: null, runtimeSpawnTerminalIncarnationId: effect.spawnIncarnationId })
      .where(eq(agents.id, scaffold.coordinator.id));
    let attempted = 0;
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args);
      attempted += 1;
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? effect.id,
        accepted: true,
      };
    });
    await runEffectSweep(db, { effectIds: [effect.id], kinds: ["runtime_input"], limit: 1 });
    // No process is coming for this incarnation, so the send boundary decides as before.
    expect(attempted).toBe(1);
  });

  it("does not send runtime input after terminal state wins behind its marker", async () => {
    const { effect, scaffold } = await insertRuntimeEffect("runtime_input", "continue after retry");
    let sends = 0;
    runtimeMocks.sendRuntimeCommand.mockImplementation(
      async (_runtimeId, _command, _timeout, _authority, commandId, before, fence) => {
        await before?.();
        await fence?.(() => {
          sends += 1;
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: commandId ?? effect.id,
          accepted: true,
        };
      },
    );

    const result = await runEffectSweep(db, {
      effectIds: [effect.id],
      kinds: ["runtime_input"],
      limit: 1,
      afterRuntimeDispatchMarked: async () => {
        await claimTaskCloseTransition(db, scaffold.taskId, {
          commandId: `test:input-close:${effect.id}`,
          ingress: "browser",
          status: "cancelled",
          cause: "user",
        });
      },
    });

    expect(result).toMatchObject({ claimed: 1, failed: 1, lostLease: 0 });
    expect(sends).toBe(0);
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled).toMatchObject({
      state: "dead",
      attemptState: "dispatched",
      lastError: "runtime_input lost its exact task_outcome owner before dispatch",
    });
    expect(settled?.dispatchedAt).not.toBeNull();
  });

  it("rejects a retry wake after an applied stop for the same replacement identity", async () => {
    const { effect, scaffold, runtime, agentId } = await insertRuntimeEffect(
      "runtime_wake",
      "scheduled retry replacement",
    );
    await seedAgentLifecycleProjection(db, agentId);
    const [owner] = await db.select().from(agents).where(eq(agents.id, agentId));
    if (!owner?.lastLifecycleEventId) throw new Error("missing retry predecessor");
    const occurrence = ulid();
    const identity = {
      agentId,
      runtimeId: runtime.runtimeId,
      executionGeneration: owner.executionGeneration + 1,
      spawnIncarnationId: crypto.randomUUID(),
    };
    const retry = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: scaffold.taskId,
        agentId,
        previousLifecycleEventId: owner.lastLifecycleEventId,
        dedupeKey: `retry-resume:${occurrence}:agent`,
        source: "system",
        payload: { type: "AgentLifecycleSpawnRequested", ...identity },
      }),
    );
    expect(retry.applied).toBe(true);
    const [armed] = await db
      .update(taskEffects)
      .set({
        originKey: `retry_resume:${occurrence}`,
        executionGeneration: identity.executionGeneration,
        spawnIncarnationId: identity.spawnIncarnationId,
      })
      .where(eq(taskEffects.id, effect.id))
      .returning();
    if (!armed) throw new Error("missing armed retry wake");
    expect(await recheckEffectExecution(db, armed)).toEqual({ outcome: "approved" });

    const stop = await db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: scaffold.taskId,
        agentId,
        previousLifecycleEventId: retry.event.id,
        dedupeKey: `retry-stop:${occurrence}`,
        source: "system",
        payload: { type: "AgentLifecycleStopRequested", ...identity, reason: "stop" },
      }),
    );
    expect(stop.applied).toBe(true);
    const [current] = await db.select().from(agents).where(eq(agents.id, agentId));
    expect(current).toMatchObject({
      runtimeId: identity.runtimeId,
      executionGeneration: identity.executionGeneration,
      turnIncarnationId: identity.spawnIncarnationId,
    });
    expect(await recheckEffectExecution(db, armed)).toMatchObject({
      outcome: "rejected",
      field: "transition_id",
      observed: stop.event.id,
    });
    await expect(runEffectSweep(db, { effectIds: [armed.id], limit: 1 })).resolves.toMatchObject({
      claimed: 1,
      failed: 1,
    });
    expect(runtimeMocks.respawnAgent).not.toHaveBeenCalled();
    expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id));
    expect(settled).toMatchObject({ state: "dead" });
  });

  const retryContinuationTransitions = [
    "exact reconnect",
    "socket close then exact reconnect",
    "Starting reconnect then Spawned",
    "process absent on reconnect",
    "superseding spawn",
  ] as const;
  it.each(retryContinuationTransitions)(
    "settles retry Continue according to the current process owner after %s",
    async (transition) => {
      const { effect, scaffold, runtime } = await insertRuntimeEffect("runtime_input", "continue");
      const agentId = scaffold.coordinator.id;
      await seedAgentLifecycleProjection(db, agentId);
      const [owner] = await db.select().from(agents).where(eq(agents.id, agentId));
      if (!owner?.lastLifecycleEventId) throw new Error("missing retry predecessor");
      const occurrence = ulid();
      const retryIncarnation = crypto.randomUUID();
      const retryGeneration = owner.executionGeneration + 1;
      const spawnRequest = (
        generation: number,
        incarnation: string,
        predecessor: string,
        key: string,
      ) =>
        db.transaction((tx) =>
          appendAndProjectAgentLifecycle(tx, {
            taskId: scaffold.taskId,
            agentId,
            previousLifecycleEventId: predecessor,
            dedupeKey: key,
            source: "system",
            payload: {
              type: "AgentLifecycleSpawnRequested",
              agentId,
              runtimeId: runtime.runtimeId,
              executionGeneration: generation,
              spawnIncarnationId: incarnation,
            },
          }),
        );
      const retry = await spawnRequest(
        retryGeneration,
        retryIncarnation,
        owner.lastLifecycleEventId,
        `retry-resume:${occurrence}:agent`,
      );
      const [armed] = await db
        .update(taskEffects)
        .set({
          originKey: `retry_resume:${occurrence}`,
          executionGeneration: retryGeneration,
          spawnIncarnationId: retryIncarnation,
        })
        .where(eq(taskEffects.id, effect.id))
        .returning();
      if (!armed) throw new Error("missing armed retry Continue");
      expect(await recheckEffectExecution(db, armed)).toEqual({ outcome: "approved" });

      const readOwner = async () =>
        (await db.select().from(agents).where(eq(agents.id, agentId)))[0];
      const readHead = async () => {
        const current = await readOwner();
        if (!current?.lastLifecycleEventId) throw new Error("missing replacement owner");
        const [head] = await db
          .select()
          .from(events)
          .where(eq(events.id, current.lastLifecycleEventId));
        if (!head) throw new Error("missing replacement owner head");
        return head;
      };
      const pid = 4343;
      const identity = {
        runtimeId: runtime.runtimeId,
        executionGeneration: retryGeneration,
        spawnIncarnationId: retryIncarnation,
      };
      const appendSpawned = (predecessor: string) =>
        db.transaction(async (tx) => {
          const spawned = await appendAndProjectAgentLifecycle(tx, {
            taskId: scaffold.taskId,
            agentId,
            previousLifecycleEventId: predecessor,
            dedupeKey: `replacement-spawned:${occurrence}`,
            source: "runtime",
            payload: { type: "AgentLifecycleSpawned", agentId, ...identity, pid, turnEpoch: 0 },
          });
          // Commit the matching wake settlement together with Spawned evidence,
          // as the runtime signal handler does. The reconnect is about a process
          // that spawned successfully, not an acknowledged-but-lost start.
          if (spawned.applied)
            await settleRuntimeSpawnEffectsFromEvidence(tx, { agentId, ...identity });
          return spawned;
        });

      if (transition !== "superseding spawn") {
        runtimeMocks.authority = registerStubRuntimeSocket(runtime.runtimeId);
        await connectTestRuntime(db, runtime.runtimeId, { session: runtimeMocks.authority });
        const [wake] = await db
          .insert(taskEffects)
          .values({
            id: ulid(),
            taskId: armed.taskId,
            effectKind: "runtime_wake",
            target: armed.target,
            runtimeId: armed.runtimeId,
            agentId: armed.agentId,
            executionGeneration: retryGeneration,
            spawnIncarnationId: retryIncarnation,
            originKey: armed.originKey,
            originCycle: armed.originCycle,
            payload: { reason: "scheduled retry replacement", restartBudget: "none" },
          })
          .returning();
        if (!wake) throw new Error("missing retry wake");
        runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
          await runSpawnDispatchBoundary(opts);
          return undefined;
        });
        await runEffectSweep(db, { effectIds: [wake.id], limit: 1 });
        const [accepted] = await db.select().from(taskEffects).where(eq(taskEffects.id, wake.id));
        expect(accepted).toMatchObject({
          state: "ambiguous",
          ambiguityDetail: { kind: "spawn_ack_without_evidence" },
        });

        if (
          transition === "socket close then exact reconnect" ||
          transition === "process absent on reconnect"
        ) {
          const spawned = await appendSpawned(retry.event.id);
          expect(spawned.applied).toBe(true);
          expect(await readOwner()).toMatchObject({ pid, turnEpoch: 0 });
          const [settledWake] = await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, wake.id));
          expect(settledWake).toMatchObject({ state: "succeeded", ambiguityDetail: null });
        }
        if (transition === "socket close then exact reconnect") {
          await expect(
            closeRuntimeSession(db, runtime.runtimeId, runtimeMocks.authority),
          ).resolves.toBe("released");
          const disconnected = await readOwner();
          expect(disconnected).toMatchObject({
            state: "unknown",
            pid: null,
            processUnconfirmedIncarnationId: retryIncarnation,
          });
          expect(disconnected?.processUnconfirmedAt).toBeInstanceOf(Date);
          expect((await readHead()).payload).toMatchObject({
            type: "AgentLifecycleDisconnected",
            ...identity,
          });
        }

        const previousHead = await readHead();
        const authority = registerStubRuntimeSocket(runtime.runtimeId);
        await connectTestRuntime(db, runtime.runtimeId, { session: authority });
        runtimeMocks.authority = authority;
        const starting = transition === "Starting reconnect then Spawned";
        const absent = transition === "process absent on reconnect";
        await reconcileActiveAgents(db, {
          runtimeId: runtime.runtimeId,
          authority,
          signal: activeAgentsSignal(
            absent
              ? []
              : [
                  {
                    agentId: String(agentId),
                    state: starting ? "starting" : "idle",
                    ...(starting ? {} : { pid }),
                    worktreePath: owner.worktreePath,
                    executionGeneration: retryGeneration,
                    spawnIncarnationId: retryIncarnation,
                    turnEpoch: 0,
                  },
                ],
            authority.connectionId,
          ),
          refireExecutionInvalidationFence: () => Promise.resolve(),
        });
        const expectedState = absent ? "unknown" : starting ? "working" : "idle";
        expect(await readOwner()).toMatchObject({
          state: expectedState,
          pid: absent || starting ? null : pid,
          executionGeneration: retryGeneration,
          turnIncarnationId: retryIncarnation,
          turnEpoch: 0,
        });
        const head = await readHead();
        expect(head).toMatchObject({
          previousLifecycleEventId: previousHead.id,
          payload: {
            type: "AgentLifecycleReconciled",
            ...identity,
            state: expectedState,
            pid: absent || starting ? null : pid,
            processAbsent: absent,
          },
        });
        if (starting) {
          const spawned = await appendSpawned(head.id);
          expect(spawned.applied).toBe(true);
          expect(await readOwner()).toMatchObject({ pid, turnEpoch: 0 });
        }
      } else {
        await spawnRequest(
          retryGeneration + 1,
          crypto.randomUUID(),
          retry.event.id,
          `user-start:${occurrence}`,
        );
      }

      const sent: Parameters<typeof sendRuntimeCommand>[1][] = [];
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        await runSendBoundary(args, () => {
          sent.push(args[1]);
        });
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck",
          commandId: args[4] ?? effect.id,
          accepted: true,
        };
      });
      const sweep = () =>
        runEffectSweep(db, { effectIds: [effect.id], kinds: ["runtime_input"], limit: 1 });

      if (transition === "process absent on reconnect" || transition === "superseding spawn") {
        expect(await recheckEffectExecution(db, armed)).toMatchObject({
          outcome: "rejected",
          field: "transition_id",
        });
        await expect(sweep()).resolves.toMatchObject({
          claimed: 1,
          failed: 1,
          ambiguous: 0,
          lostLease: 0,
        });
        expect(sent).toEqual([]);
        expect(runtimeMocks.sendRuntimeCommand).not.toHaveBeenCalled();
        const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
        expect(settled).toMatchObject({ state: "dead", ambiguityDetail: null, dispatchedAt: null });
      } else {
        await expect(sweep()).resolves.toMatchObject({
          claimed: 1,
          completed: 1,
          failed: 0,
          ambiguous: 0,
        });
        await expect(sweep()).resolves.toMatchObject({ claimed: 0 });
        expect(sent).toMatchObject([
          { type: "SendInput", agentId: String(agentId), text: "continue" },
        ]);
        const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
        expect(settled).toMatchObject({
          state: "succeeded",
          attemptState: "acked",
          ambiguityDetail: null,
        });
      }
      const card = await resolveTaskCard(db, scaffold.taskId);
      if (!card) throw new Error("missing task presentation");
      expect(taskPresentationStateFromEntity(card).attention).not.toContain("recovery");
    },
  );

  it("preserves ambiguity metadata with safe public failure text", async () => {
    const ackError = "runtime input owner does not match the active generation";
    const { effect } = await insertRuntimeEffect("runtime_input", "continue after rejection");
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args);
      throw new CommandAckRejectedError(args[4] ?? "missing", ackError);
    });

    expect(
      await runEffectSweep(db, {
        effectIds: [effect.id],
        kinds: ["runtime_input"],
        limit: 1,
      }),
    ).toMatchObject({ claimed: 1, ambiguous: 1, lostLease: 0 });

    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled).toMatchObject({
      state: "ambiguous",
      attemptState: "dispatched",
      lastError: "Internal server error",
      ambiguityDetail: {
        version: 1,
        kind: "dispatch_outcome_unresolved",
        summary: "Internal server error",
        context: { effectKind: "runtime_input" },
      },
    });
    expect(settled?.lastError).not.toContain("Command rejected:");
  });

  it.each(["same", "other"] as const)(
    "an unknown-agent refusal naming the %s agent",
    async (named) => {
      const { effect, scaffold } = await insertRuntimeEffect("runtime_input", "continue");
      const agentId = named === "same" ? effect.agentId : `${String(effect.agentId)}0`;
      runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
        await runSendBoundary(args);
        throw new CommandAckRejectedError(args[4] ?? "missing", `unknown agent: ${agentId}`);
      });
      const sweep = () =>
        runEffectSweep(db, { effectIds: [effect.id], kinds: ["runtime_input"], limit: 1 });

      expect(await sweep()).toMatchObject({
        claimed: 1,
        ambiguous: named === "same" ? 0 : 1,
        lostLease: 0,
      });
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      const continues = () =>
        db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.notificationId, `lost-input:${effect.id}`));
      if (named === "other") {
        expect(settled).toMatchObject({
          state: "ambiguous",
          ambiguityDetail: { kind: "dispatch_outcome_unresolved" },
        });
        expect(await continues()).toHaveLength(0);
        return;
      }
      // Refused before enqueue: settled dead and the Continue is owed once.
      expect(settled).toMatchObject({
        state: "dead",
        attemptState: "dispatched",
        lastError: "runtime rejected input: unknown agent",
        ambiguityDetail: { kind: "runtime_input_unknown_agent" },
      });
      expect(await continues()).toMatchObject([
        { kind: "resume_continue_nudge", payload: "continue" },
      ]);
      expect(await sweep()).toMatchObject({ claimed: 0 });
      expect(await continues()).toHaveLength(1);
      const card = await resolveTaskCard(db, scaffold.taskId);
      if (!card) throw new Error("missing task presentation");
      expect(taskPresentationStateFromEntity(card).attention).not.toContain("recovery");
    },
  );

  it.each([
    ["completed", "dead"],
    ["failed", "ambiguous"],
  ] as const)("a %s close leaves the task's unresolved inputs %s", async (status, expected) => {
    const { effect, scaffold } = await insertRuntimeEffect("runtime_input", "continue");
    const unresolved = {
      state: "ambiguous" as const,
      attemptState: "dispatched" as const,
      dispatchedAt: new Date(),
      ambiguousAt: new Date(),
    };
    await db
      .update(taskEffects)
      .set({
        ...unresolved,
        lastError: "ack lost",
        ambiguityDetail: { version: 1, kind: "dispatch_outcome_unresolved", summary: "ack lost" },
      })
      .where(eq(taskEffects.id, effect.id));
    const [refused] = await db
      .insert(taskEffects)
      .values({
        ...effect,
        ...unresolved,
        id: ulid(),
        originKey: `effect:${crypto.randomUUID()}`,
        lastError: "runtime rejected input: unknown agent",
        ambiguityDetail: {
          version: 1,
          kind: "runtime_input_unknown_agent",
          summary: "runtime rejected input: unknown agent",
        },
      })
      .returning();
    if (!refused) throw new Error("missing refused input");
    const { effect: elsewhere } = await insertRuntimeEffect("runtime_input", "continue");
    await db.update(taskEffects).set(unresolved).where(eq(taskEffects.id, elsewhere.id));

    await claimTaskCloseTransition(db, scaffold.taskId, {
      commandId: `test:close-retires-inputs:${effect.id}`,
      ingress: "browser",
      ...(status === "failed"
        ? { status, cause: "runtime" as const }
        : { status, cause: "user" as const }),
    });

    const rows = await db.select().from(taskEffects);
    const row = (id: string) => rows.find((candidate) => candidate.id === id);
    expect(row(effect.id)).toMatchObject({
      state: expected,
      lastError:
        expected === "dead" ? "task closed before the input delivery was resolved" : "ack lost",
    });
    expect(row(refused.id)).toMatchObject({
      state: expected,
      lastError: "runtime rejected input: unknown agent",
    });
    expect(row(elsewhere.id)).toMatchObject({ state: "ambiguous" });
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, scaffold.taskId)),
    ).toEqual([]);
  });

  it("an input whose ACK is lost after its task was cancelled is retired, not left ambiguous", async () => {
    const { effect, scaffold, runtime } = await insertRuntimeEffect("runtime_input", "continue");
    runtimeMocks.sendRuntimeCommand.mockImplementation(async (...args) => {
      await runSendBoundary(args);
      await claimTaskCloseTransition(db, scaffold.taskId, {
        commandId: `test:lost-ack-after-close:${effect.id}`,
        ingress: "browser",
        status: "cancelled",
        cause: "user",
      });
      throw new CommandAckLostError({
        runtimeId: runtime.runtimeId,
        commandId: args[4] ?? "missing",
        commandType: "SendInput",
        dispatchedAt: new Date(),
        message: "lost input ACK",
      });
    });

    await runEffectSweep(db, { effectIds: [effect.id], kinds: ["runtime_input"], limit: 1 });

    expect(
      (await db.select().from(taskStates).where(eq(taskStates.taskId, scaffold.taskId)))[0],
    ).toMatchObject({ phase: "closed", outcome: "abandoned" });
    const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(settled).toMatchObject({
      state: "dead",
      lastError: "task closed before the input delivery was resolved",
      ambiguityDetail: { kind: "dispatch_outcome_unresolved" },
    });
    expect(
      await db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.notificationId, `lost-input:${effect.id}`)),
    ).toHaveLength(0);
  });

  it("still finalizes a cancelled task's first start after its queue was rebound to another runtime", async () => {
    const { effect, scaffold } = await insertRuntimeEffect(
      "runtime_spawn",
      "first-start-queue-rebound",
    );
    const armed = await makeLifecycleOwnedFirstStart(effect, { schedulerClaim: true });
    const leaseToken = ulid();
    await db
      .update(taskEffects)
      .set({
        state: "leased",
        leaseToken,
        leaseExpiresAt: new Date(Date.now() + 60_000),
        // Never dispatched: the pre-execution fence rejected it before any send.
        attemptState: "claimed",
      })
      .where(eq(taskEffects.id, armed.id));
    await claimTaskCloseTransition(db, scaffold.taskId, {
      commandId: `test:queue-rebound-finalizer:${armed.id}`,
      ingress: "browser",
      status: "cancelled",
      cause: "user",
    });

    // The attempt was placed on a runtime that is not the queue's binding —
    // conversation routing does this, and an admin rebind does it retroactively.
    const otherRuntimeId = ulid();
    await db.insert(runtimes).values({
      id: otherRuntimeId,
      accountId: scaffold.accountId,
      name: `rebound-${otherRuntimeId}`,
      apiKeyHash: "hash",
      status: "connected",
    });

    const [leasedEffect] = await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id));
    if (!leasedEffect) throw new Error("leased first-start fixture missing");

    await expect(
      finalizeStaleFirstStart(db, {
        effect: leasedEffect,
        leaseToken,
        error: "pre-execution scheduler_claim fence rejected the armed effect",
      }),
    ).resolves.toBe("settled");

    // Terminal cleanup settles the exact effect without mutating legacy claims.
    expect(
      (await db.select().from(taskEffects).where(eq(taskEffects.id, armed.id)))[0],
    ).toMatchObject({ state: "dead", leaseToken: null });
  });

  it("dispatches the target runtime first start with the queue's captured source binding", async () => {
    const { effect, scaffold } = await insertRuntimeEffect(
      "runtime_spawn",
      "cross-host-first-start",
    );
    const { runtimeId: sourceRuntimeId } = await createTestRuntime(db, {
      accountId: scaffold.accountId,
    });
    const armed = await makeLifecycleOwnedFirstStart(effect, {
      schedulerClaim: true,
      queueRuntimeId: sourceRuntimeId,
    });
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await opts.beforeSpawnDispatch?.();
      return undefined;
    });
    expect(await dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(armed))).toBe(
      "accepted_unsettled",
    );
    expect(runtimeMocks.respawnAgent).toHaveBeenCalledTimes(1);
  });

  it.each(["runtime_spawn", "runtime_wake"] as const)(
    "retries %s after a workspace-busy ACK with the same command identity",
    async (kind) => {
      const { effect, scaffold } = await insertRuntimeEffect("runtime_spawn", "cleanup-busy");
      if (kind === "runtime_wake")
        await db
          .update(taskEffects)
          .set({ effectKind: kind, payload: { reason: "cleanup-busy" } })
          .where(eq(taskEffects.id, effect.id));
      const [beforeAgent] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, scaffold.coordinator.id));
      const [beforeState] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, scaffold.taskId));
      const commandIds: string[] = [];
      runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
        await runSpawnDispatchBoundary(opts);
        const commandId = opts.spawnAttempt?.commandId;
        if (!commandId) throw new Error("missing spawn command identity");
        commandIds.push(commandId);
        if (commandIds.length === 1)
          throw new CommandAckRejectedError(
            commandId,
            "workspace cleanup is in progress",
            "workspace_cleanup_in_progress",
          );
        return undefined;
      });
      expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1 })).toMatchObject({
        claimed: 1,
        failed: 1,
        ambiguous: 0,
      });
      const [pending] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(pending).toMatchObject({
        state: "pending",
        attemptState: "claimed",
        dispatchedAt: null,
        dispatchConnectionSeq: null,
        dispatchInstanceId: null,
        processAbsentAtSeq: null,
        processAbsentInstanceId: null,
        executionGeneration: effect.executionGeneration,
        spawnIncarnationId: effect.spawnIncarnationId,
        result: null,
      });
      expect(pending?.retryNotBefore).toBeInstanceOf(Date);
      expect(pending?.retryGaveUpAt).toBeNull();
      const [afterAgent] = await db
        .select()
        .from(agents)
        .where(eq(agents.id, scaffold.coordinator.id));
      expect(afterAgent).toMatchObject({
        state: beforeAgent?.state,
        executionGeneration: beforeAgent?.executionGeneration,
        turnIncarnationId: beforeAgent?.turnIncarnationId,
        pid: beforeAgent?.pid,
        errorType: beforeAgent?.errorType,
        runtimeSpawnAcceptedConnectionSeq: null,
      });
      const [afterState] = await db
        .select()
        .from(taskStates)
        .where(eq(taskStates.taskId, scaffold.taskId));
      expect(afterState).toEqual(beforeState);
      const now = await effectRetryClock(db, { effectIds: [effect.id] });
      expect(await runEffectSweep(db, { effectIds: [effect.id], limit: 1, now })).toMatchObject({
        claimed: 1,
        ambiguous: 1,
        failed: 0,
      });
      expect(commandIds).toHaveLength(2);
      expect(commandIds[1]).toBe(commandIds[0]);
      if (!effect.runtimeId || effect.executionGeneration === null || !effect.spawnIncarnationId)
        throw new Error("missing spawn evidence identity");
      expect(
        await settleExactRuntimeSpawnEffectFromEvidence(db, effect.id, {
          runtimeId: effect.runtimeId,
          agentId: scaffold.coordinator.id,
          executionGeneration: effect.executionGeneration,
          spawnIncarnationId: effect.spawnIncarnationId,
        }),
      ).toBe(true);
      const [settled] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(settled?.state).toBe("succeeded");
    },
  );

  it("preserves true ACK-loss as ambiguous after the send boundary", async () => {
    const { effect } = await insertRuntimeEffect("runtime_spawn", "ack-loss");
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await runSpawnDispatchBoundary(opts);
      throw new CommandAckLostError({
        runtimeId: effect.runtimeId ?? "missing",
        commandId: `spawn:ack-loss`,
        commandType: "SpawnAgent",
        dispatchedAt: new Date(),
        message: "socket closed after SpawnAgent send",
      });
    });

    const outcome = await dispatchArmedRuntimeSpawn(db, runtimeSpawnAttemptFromEffect(effect));

    expect(outcome).toBe("ambiguous");
    const [persisted] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
    expect(persisted).toMatchObject({
      state: "ambiguous",
      attemptState: "dispatched",
      ambiguityDetail: {
        summary: "Runtime command acknowledgement was lost; execution is uncertain",
      },
    });
    expect(persisted?.dispatchedAt).toBeInstanceOf(Date);
  });
});

describe("effect attempt failure logging", () => {
  async function insertExitRepair() {
    const scaffold = await scaffoldTask(db, {
      withWorker: false,
      taskNumber: Math.floor(Math.random() * 1_000_000) + 1,
      taskSlug: `exit-${ulid().slice(-10).toLowerCase()}`,
    });
    const [state] = await db
      .select()
      .from(taskStates)
      .where(eq(taskStates.taskId, scaffold.taskId));
    if (!state) throw new Error("missing task state");
    const [effect] = await db
      .insert(taskEffects)
      .values({
        id: ulid(),
        taskId: scaffold.taskId,
        effectKind: "db_repair",
        target: String(scaffold.coordinator.id),
        originCycle: state.cycle,
        payload: { repairKey: `runtime_agent_exit:${ulid()}` },
      })
      .returning();
    if (!effect) throw new Error("missing exit repair");
    return effect;
  }

  async function failExitRepair(error: Error) {
    const effect = await insertExitRepair();
    const followup = vi
      .spyOn(runtimeSignals, "runRuntimeAgentExitFollowup")
      .mockRejectedValue(error);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await runEffectSweep(db, { effectIds: [effect.id] });
      expect(followup).toHaveBeenCalledOnce();
      const logged = warn.mock.calls.filter(([tag]) => tag === "[task-effect] attempt_failed");
      const [persisted] = await db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      return { effect, logged, persisted };
    } finally {
      followup.mockRestore();
      warn.mockRestore();
    }
  }

  it("logs a retryable handler failure and re-arms the effect", async () => {
    const { effect, logged, persisted } = await failExitRepair(new Error("exit follow-up failed"));
    expect(logged).toEqual([
      [
        "[task-effect] attempt_failed",
        { effectId: effect.id, effectKind: "db_repair", error: "Internal server error" },
      ],
    ]);
    expect(persisted).toMatchObject({ state: "pending", retryAttempts: 1 });
  });

  it("keeps a wrapped deadlock in server diagnostics and persists safe failure copy", async () => {
    const deadlock = Object.assign(new Error("deadlock detected"), {
      code: "40P01",
      severity: "ERROR",
    });
    const error = new DrizzleQueryError(
      'select "id" from "tasks" where "id" = $1 for no key update',
      ["t"],
      deadlock,
    );
    const diagnostic = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { effect, logged, persisted } = await failExitRepair(error);
    expect(diagnostic).toHaveBeenCalledWith("[effect-handler] failed:", error);
    diagnostic.mockRestore();
    expect(logged).toEqual([
      [
        "[task-effect] attempt_failed",
        {
          effectId: effect.id,
          effectKind: "db_repair",
          error: "Internal server error",
        },
      ],
    ]);
    expect(persisted?.lastError).toBe("Internal server error");
    expect(JSON.stringify(persisted)).not.toContain("Failed query");
    expect(persisted).toMatchObject({ state: "pending", retryAttempts: 1 });
  });
});

describe("durable launch shape", () => {
  it("requires the canonical launch fields", () => {
    const launch = {
      initialPrompt: "context",
      adapterType: "claude",
      model: "sonnet",
      jwtRole: "manager",
      gitConfig: null,
      linkedRepos: [],
    };
    expect(durableSpawnLaunchSchema.parse(launch)).toEqual(launch);
    expect(durableSpawnLaunchSchema.safeParse({ ...launch, managerFirstStart: true }).success).toBe(
      false,
    );
    expect(
      durableSpawnLaunchSchema.safeParse({ ...launch, managerFirstStart: false }).success,
    ).toBe(false);
    expect(durableSpawnLaunchSchema.safeParse({ ...launch, arbitraryOption: true }).success).toBe(
      false,
    );
  });
});

describe("resume-owned first start launches", () => {
  type Resumed = Awaited<ReturnType<typeof resumedStart>>;

  async function resumedStart(
    options: {
      ready?: boolean;
      firstStart?: boolean;
      payload?: JsonObject;
      provision?: "pending" | "dead" | "succeeded";
      /** Seed the frozen first-start configuration a canonical start commits. */
      frozen?: boolean;
    } = {},
  ) {
    const f = await insertRuntimeEffect("runtime_spawn", "resumed start");
    const armed =
      options.firstStart === false ? f.effect : await makeLifecycleOwnedFirstStart(f.effect);
    await db
      .update(agents)
      .set({ state: "unknown", pid: null, lastSpawnAt: null })
      .where(eq(agents.id, f.agentId));
    const frozen = options.frozen ? await frozenFirstStart(f.runtime.runtimeId) : {};
    const [original] = await db
      .update(taskEffects)
      .set({ payload: { ...(armed.payload as object), ...frozen, ...options.payload } })
      .where(eq(taskEffects.id, armed.id))
      .returning();
    if (!original) throw new Error("original start missing");
    const provisionId = ulid();
    if (options.provision) {
      const { REPOSITORY_BOUND_PROVISION_CAPABILITIES } = await import("@/server/runtime/protocol");
      const current = registerStubRuntimeSocket(f.runtime.runtimeId, [
        ...REPOSITORY_BOUND_PROVISION_CAPABILITIES,
        "pinned-start-branch-check-v1",
      ]);
      f.authority = current;
      runtimeMocks.authority = current;
      await connectTestRuntime(db, f.runtime.runtimeId, { session: current });
      await db
        .update(runtimes)
        .set({
          capabilities: [
            ...REPOSITORY_BOUND_PROVISION_CAPABILITIES,
            "pinned-start-branch-check-v1",
          ],
        })
        .where(eq(runtimes.id, f.runtime.runtimeId));
      await db
        .update(tasks)
        .set({ kind: "goal", baseBranch: "custom-base" })
        .where(eq(tasks.id, f.scaffold.taskId));
      await seedVerifiedGitAgents(db, f.scaffold, [f.agentId], {
        repoUrl: "https://example.test/group/repo.git",
        verifiedOwner: {
          provider: "gitlab",
          forgeOrigin: "https://example.test",
          repositoryId: "123",
        },
      });
      const { readTaskRepositoryIdentity } = await import("@/server/git/task-repository");
      const { readSelectedBaseProvisionIntent } =
        await import("@/server/task-state/goal-base-provision-intent");
      const [goal] = await db.select().from(tasks).where(eq(tasks.id, f.scaffold.taskId));
      if (!goal) throw new Error("Missing provision owner");
      const selected = await readTaskRepositoryIdentity(db, goal);
      await db.insert(events).values({
        id: ulid(),
        taskId: goal.id,
        eventType: "GoalBaseProvisionIntent",
        source: "user",
        payload: {
          type: "GoalBaseProvisionIntent",
          actorId: f.scaffold.userId,
          intent: {
            kind: "grant",
            remoteId: selected.ref.remoteId,
            repoUrl: selected.savedUrl,
            repositoryOwner: selected.verifiedOwner,
            branch: selected.baseBranch,
            sourceRef: selected.remoteDefaultBranch,
          },
        },
      });
      const recipe = await readSelectedBaseProvisionIntent(db, goal, selected);
      if (!recipe) throw new Error("Missing provision grant");
      await db.insert(taskEffects).values({
        id: provisionId,
        taskId: f.scaffold.taskId,
        effectKind: "base_branch_provision",
        target: "custom-base",
        originKey: original.originKey,
        originCycle: original.originCycle,
        state: options.provision,
        // A pending provision stays parked: the spawn must wait, not run the provider.
        availableAt: new Date(Date.now() + 60 * 60_000),
        payload: recipe,
        lastError: options.provision === "dead" ? "provider refused" : null,
      });
    }
    const assignmentId = ulid();
    await db.insert(pendingAgentInputs).values({
      id: assignmentId,
      taskId: f.scaffold.taskId,
      targetAgentId: f.agentId,
      kind: "assignment",
      payload: "accepted assignment",
    });
    await pauseTaskExecution(db, {
      taskId: f.scaffold.taskId,
      userId: f.scaffold.userId,
      commandId: `pause:${original.id}`,
    });
    const [remembered] = await db
      .select()
      .from(taskAgentResumeOwners)
      .where(eq(taskAgentResumeOwners.agentId, f.agentId));
    if (remembered?.mode !== "rearm") throw new Error("rearm resume owner missing");
    if (options.ready === false) resetRuntimeConnectionsForTests();
    await resumeTaskExecution(db, {
      taskId: f.scaffold.taskId,
      userId: f.scaffold.userId,
      commandId: `resume:${original.id}`,
    });
    await reconcileAdmittedTaskResumeOwner(db, remembered.id);
    return { ...f, original, provisionId, assignmentId, ownerId: remembered.id };
  }

  async function frozenFirstStart(runtimeId: string) {
    const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
    if (!runtime) throw new Error("runtime missing");
    const effectiveLaunch = await resolveEffectiveFirstStartLaunchSpec({
      runtimeId,
      activeConnectionId: runtime.activeConnectionId,
      activeConnectionSeq: runtime.activeConnectionSeq,
      availableAdapters: runtime.availableAdapters,
      config: { type: "claude", model: runtime.availableAdapters[0]?.models[0]?.id ?? "opus" },
    });
    return {
      startConfigurationHash: "a".repeat(64),
      effectiveLaunch,
      // Linked repositories need manager authority; the frozen (empty) list must still survive.
      firstStartLinkedRepos: [],
      firstStartParentBranch: "unc/goal-parent",
      firstStartExpectedParentSha: "c".repeat(40),
      goalStartWitness: { goalTaskId: null },
    } satisfies JsonObject;
  }

  /** Capture every SpawnAgent attempt that reaches the dispatch boundary. */
  function captureSends() {
    const sent: object[] = [];
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      await runSpawnDispatchBoundary(opts, () => {
        sent.push(opts);
      });
      return undefined;
    });
    return sent;
  }

  function expectFrozenSend(
    send: object | undefined,
    frozen: Awaited<ReturnType<typeof frozenFirstStart>>,
  ) {
    expect(send).toMatchObject({
      firstStart: true,
      firstStartLinkedRepos: [],
      firstStartParentBranch: frozen.firstStartParentBranch,
      firstStartExpectedParentSha: frozen.firstStartExpectedParentSha,
      spawnAttempt: { effectiveLaunch: frozen.effectiveLaunch },
    });
  }

  async function owner(r: Pick<Resumed, "ownerId">) {
    return (
      await db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, r.ownerId))
    )[0];
  }

  async function launch(r: Pick<Resumed, "ownerId">) {
    const bound = await owner(r);
    if (bound?.state !== "launching" || !bound.launchEffectId)
      throw new Error(`resume owner is not launching: ${JSON.stringify(bound)}`);
    const [row] = await db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.id, bound.launchEffectId));
    if (!row) throw new Error("resume launch missing");
    return row;
  }

  async function effectRow(id: string) {
    return (await db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0];
  }

  /** A refused prerequisite fences the agent: the next ownerless pass arms nothing and keeps the assignment. */
  async function expectFencedWithoutReplacement(r: Resumed) {
    const [agent] = await db.select().from(agents).where(eq(agents.id, r.agentId));
    expect(agent).toMatchObject({ state: "errored", errorType: "spawn_failed", pid: null });
    await requestPendingInputDrain(db, r.agentId, { kind: "ensure" });
    expect(
      await db
        .select({ id: taskEffects.id })
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, r.scaffold.taskId),
            eq(taskEffects.effectKind, "agent_spawn_request"),
          ),
        ),
    ).toEqual([]);
    expect(
      await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, r.assignmentId)),
    ).toHaveLength(1);
  }

  function countSends() {
    const sent = { count: 0 };
    runtimeMocks.respawnAgent.mockImplementation(async (_db, _agentId, opts) => {
      const [agent] = await db.select().from(agents).where(eq(agents.id, _agentId));
      if (!agent) throw new Error("Missing spawn agent");
      const expiries = [];
      if (agent.executionRepo?.kind === "git") {
        const { resolveStoredAgentExecutionTarget, buildExecutionSpawnGitConfig } =
          await import("@/server/engine/agent-execution-repo");
        const { spawnRepoExpiry } = await import("@/server/engine/spawn-repository-credentials");
        const target = await resolveStoredAgentExecutionTarget(db, agent);
        const config = await buildExecutionSpawnGitConfig(db, target, {
          wireName: agent.wireName,
          user: undefined,
          worktree: (repo) => ({ type: "Detached", parentBranch: repo.defaultBranch }),
        });
        if (!config) throw new Error("Missing spawn credential");
        expiries.push(spawnRepoExpiry(config));
      }
      await runSpawnDispatchBoundary(
        opts,
        () => {
          sent.count += 1;
        },
        expiries,
      );
      return undefined;
    });
    return sent;
  }

  /** An unrelated agent's hold, launching on its own pending bound launch, must survive every exact release. */
  async function unrelatedOwner() {
    const other = await insertRuntimeEffect("runtime_spawn", "unrelated hold");
    const id = ulid();
    await db.insert(taskAgentResumeOwners).values({
      id,
      agentId: other.agentId,
      taskId: other.scaffold.taskId,
      runtimeId: other.runtime.runtimeId,
      mode: "rearm",
      state: "launching",
      predecessorExecutionGeneration: 7,
      predecessorSpawnIncarnationId: other.effect.spawnIncarnationId,
      demandOrderId: ulid(),
      continueNotificationId: ulid(),
      admittedAt: new Date(),
      admittedCommandId: ulid(),
      successorExecutionGeneration: other.effect.executionGeneration,
      successorSpawnIncarnationId: other.effect.spawnIncarnationId,
      launchEffectId: other.effect.id,
    });
    return id;
  }

  async function expectReleased(r: Resumed, unrelated: string) {
    expect(await owner(r)).toBeUndefined();
    expect(
      (
        await db.execute<{ id: number }>(
          runtimeCommittedAgentIdsSql({ runtimeId: r.runtime.runtimeId }),
        )
      ).rows.map((row) => row.id),
    ).not.toContain(r.agentId);
    expect(
      await readTaskInputExecutionBlocked(db, { taskId: r.scaffold.taskId, agentId: r.agentId }),
    ).toBe(false);
    expect(
      await db.select().from(taskAgentResumeOwners).where(eq(taskAgentResumeOwners.id, unrelated)),
    ).toMatchObject([{ state: "launching" }]);
  }

  function restoreReadiness(r: Resumed) {
    runtimeMocks.authority = r.authority;
    markRuntimeReady(
      r.runtime.runtimeId,
      r.authority.connectionId,
      r.authority.activeConnectionSeq,
    );
  }

  async function expectStagedUnsent(r: Resumed) {
    const row = await launch(r);
    expect(row).toMatchObject({ state: "pending", dispatchedAt: null });
    expect(row.attemptState === null || row.attemptState === "claimed").toBe(true);
    return row;
  }

  it("dispatches a resumed never-sent first start with its frozen payload and settles the hold from exact spawn", async () => {
    const sent = captureSends();
    const r = await resumedStart({ frozen: true, payload: { transientRetries: 1 } });
    const frozen = await frozenFirstStart(r.runtime.runtimeId);
    const row = await launch(r);
    expect(sent).toHaveLength(1);
    expectFrozenSend(sent[0], frozen);
    expect(row.state).toBe("ambiguous");
    expect(row.attemptState).toBe("dispatched");
    expect(row.originKey).not.toBe(r.original.originKey);
    expect(row.payload).toMatchObject({ firstStart: true, ...frozen });
    expect(row.payload).not.toHaveProperty("transientRetries");
    expect((row.payload as { requestId: string }).requestId).not.toBe(
      (r.original.payload as { requestId: string }).requestId,
    );
    const streamEpoch = crypto.randomUUID();
    await setRuntimeStateStream(db, r.runtime.runtimeId, { epoch: streamEpoch, sequence: 0 });
    setTestDb(db);
    try {
      await handleRuntimeSignal(
        {
          type: "AgentSpawned",
          agentId: String(r.agentId),
          executionGeneration: row.executionGeneration ?? -1,
          spawnIncarnationId: row.spawnIncarnationId ?? "missing",
          streamEpoch,
          stateSequence: 1,
          turnEpoch: 0,
          pid: 778,
        },
        testSignalContext({
          runtimeId: r.runtime.runtimeId,
          connectionId: r.authority.connectionId,
          sessionAuthority: r.authority,
          signalId: ulid(),
        }),
      );
    } finally {
      setTestDb(null);
    }
    expect(await owner(r)).toBeUndefined();
    expect((await effectRow(row.id))?.state).toBe("succeeded");
    expect(
      await db
        .select({ id: pendingAgentInputs.id })
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.id, r.assignmentId)),
    ).toHaveLength(1);
  });

  it("waits for the original pending base-branch provision before sending", async () => {
    const sent = countSends();
    const r = await resumedStart({ provision: "pending" });
    const row = await launch(r);
    expect(sent.count).toBe(0);
    expect(row).toMatchObject({ state: "pending", dispatchedAt: null });
    expect((await owner(r))?.launchEffectId).toBe(row.id);
  });

  it("compensates a resumed first start whose original provision was refused and releases its hold", async () => {
    const unrelated = await unrelatedOwner();
    const sent = countSends();
    const r = await resumedStart({ provision: "dead" });
    expect(sent.count).toBe(0);
    await expectReleased(r, unrelated);
    await expectFencedWithoutReplacement(r);
  });

  it.each(["pending", "expired lease"] as const)(
    "keeps a Resume launch and queued input across the old spawn retry horizon (%s)",
    async (state) => {
      const sent = countSends();
      const r = await resumedStart({ provision: "pending" });
      const row = await launch(r);
      const future = new Date(Date.now() + RETRY_GIVE_UP_MS + 60_000);
      await db
        .update(taskEffects)
        .set({
          availableAt: new Date(0),
          retryFirstFailedAt: new Date(future.getTime() - RETRY_GIVE_UP_MS - 60_000),
          retryAttempts: 12,
          retryNotBefore: new Date(0),
          retryLastError: LEGACY_PROVISION_WAIT,
        })
        .where(eq(taskEffects.id, row.id));
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(future.getTime() + 10_000) })
        .where(eq(taskEffects.id, r.provisionId));
      await db
        .update(runtimes)
        .set({ connectionLeaseAt: future })
        .where(eq(runtimes.id, r.runtime.runtimeId));
      if (state === "expired lease") {
        await db
          .update(taskEffects)
          .set({
            state: "leased",
            leaseToken: ulid(),
            // Put this fixture first without sweeping other tests’ leases.
            leaseExpiresAt: new Date(-1000),
            attemptState: "claimed",
          })
          .where(eq(taskEffects.id, row.id));
        await sweepExpiredLeases(db, { now: future, limit: 1 });
      } else {
        await runEffectSweep(db, { effectIds: [row.id], limit: 1, now: future });
      }
      await requestPendingInputDrain(db, r.agentId, { kind: "ensure" });
      expect(await effectRow(row.id)).toMatchObject({
        state: "pending",
        retryAttempts: 0,
        retryFirstFailedAt: null,
        retryGaveUpAt: null,
        dispatchedAt: null,
      });
      expect((await owner(r))?.launchEffectId).toBe(row.id);
      expect(sent.count).toBe(0);
      expect(
        await db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, r.scaffold.taskId),
              eq(taskEffects.effectKind, "agent_spawn_request"),
            ),
          ),
      ).toEqual([]);
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, r.assignmentId)),
      ).toHaveLength(1);
    },
  );

  it("preserves provision through Pause and Resume and then recovers a catalog refusal", async () => {
    const sent = countSends();
    const r = await resumedStart({ provision: "dead", frozen: true });
    const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, r.runtime.runtimeId));
    if (!runtime) throw new Error("runtime missing");
    const route = vi
      .spyOn(EFFECT_HANDLERS, "base_branch_provision")
      .mockResolvedValue({ outcome: "waiting", reason: "provider not ready" });
    try {
      await requestBrowserAgentRespawn(db, {
        projectId: r.scaffold.projectId,
        taskId: r.scaffold.taskId,
        agentId: r.agentId,
        userId: r.scaffold.userId,
        commandId: ulid(),
      });
      await flushBackgroundWork();
      const [retry] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, r.scaffold.taskId),
            eq(taskEffects.effectKind, "runtime_spawn"),
            eq(taskEffects.state, "pending"),
          ),
        );
      const retryPayload = retry?.payload as
        | { firstStartRecovery?: { provisionEffectId: string } }
        | undefined;
      const dependencyId = retryPayload?.firstStartRecovery?.provisionEffectId;
      if (!retry || !dependencyId) throw new Error("Manual Start did not arm its dependency");
      expect(sent.count).toBe(0);
      await pauseTaskExecution(db, {
        taskId: r.scaffold.taskId,
        userId: r.scaffold.userId,
        commandId: ulid(),
      });
      await resumeTaskExecution(db, {
        taskId: r.scaffold.taskId,
        userId: r.scaffold.userId,
        commandId: ulid(),
      });
      const [remembered] = await db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.agentId, r.agentId));
      if (!remembered) throw new Error("Retry Resume owner missing");
      await reconcileAdmittedTaskResumeOwner(db, remembered.id);
      const [resumed] = await db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.id, remembered.id));
      if (!resumed?.launchEffectId) throw new Error("Retry Resume launch missing");
      const successor = await effectRow(resumed.launchEffectId);
      expect(successor?.payload).toMatchObject({
        firstStart: true,
        firstStartRecovery: { provisionEffectId: dependencyId },
      });
      expect(successor?.state).toBe("pending");
      expect(sent.count).toBe(0);
      route.mockResolvedValue({ outcome: "succeeded" });
      await db.update(runtimes).set({ availableAdapters: [] }).where(eq(runtimes.id, runtime.id));
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.id, dependencyId));
      await db
        .update(taskEffects)
        .set({ availableAt: new Date(0) })
        .where(eq(taskEffects.id, resumed.launchEffectId));
      await runEffectSweep(db, { effectIds: [resumed.launchEffectId], limit: 1 });
      expect((await effectRow(dependencyId))?.state).toBe("succeeded");
      const refused = await effectRow(resumed.launchEffectId);
      if (!refused) throw new Error("Catalog refusal missing");
      expect(refused.result).toMatchObject({ catalogRefusedBeforeSend: true });
      expect(await recheckEffectExecution(db, refused)).toMatchObject({
        outcome: "rejected",
        field: "origin_key",
      });
      expect(sent.count).toBe(0);
      expect(
        await db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.id, remembered.id)),
      ).toHaveLength(0);
      await db
        .update(runtimes)
        .set({ availableAdapters: runtime.availableAdapters })
        .where(eq(runtimes.id, runtime.id));
      await requestBrowserAgentRespawn(db, {
        projectId: r.scaffold.projectId,
        taskId: r.scaffold.taskId,
        agentId: r.agentId,
        userId: r.scaffold.userId,
        commandId: ulid(),
      });
      await flushBackgroundWork();
      expect((await effectRow(resumed.launchEffectId))?.lastError).toBeNull();
      expect(sent.count).toBe(1);
    } finally {
      route.mockRestore();
    }
  });

  it("recovers a catalog refusal on a provisioned Manual Start without losing its frozen launch", async () => {
    const sent = countSends();
    const r = await resumedStart({ provision: "dead", frozen: true });
    const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, r.runtime.runtimeId));
    if (!runtime) throw new Error("Missing runtime");
    const route = vi
      .spyOn(EFFECT_HANDLERS, "base_branch_provision")
      .mockResolvedValue({ outcome: "succeeded" });
    try {
      await db
        .update(runtimes)
        .set({ availableAdapters: [] })
        .where(eq(runtimes.id, r.runtime.runtimeId));
      const manual = {
        projectId: r.scaffold.projectId,
        taskId: r.scaffold.taskId,
        agentId: r.agentId,
        userId: r.scaffold.userId,
        commandId: ulid(),
      };
      await requestBrowserAgentRespawn(db, manual);
      await flushBackgroundWork();
      expect(sent.count).toBe(0);
      const [catalog] = await db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, r.scaffold.taskId),
            sql`${taskEffects.result}->>'catalogRefusedBeforeSend' = 'true'`,
          ),
        );
      if (!catalog) throw new Error("Retry did not record a catalog refusal");
      expect(route).toHaveBeenCalledTimes(1);
      await db
        .update(runtimes)
        .set({ availableAdapters: runtime.availableAdapters })
        .where(eq(runtimes.id, r.runtime.runtimeId));
      await expect(
        requestBrowserAgentRespawn(db, {
          ...manual,
          commandId: ulid(),
          coordinatorConfig: { type: "claude", model: "conflicting" },
        }),
      ).rejects.toThrow("first-start selection is already committed");
      await requestBrowserAgentRespawn(db, { ...manual, commandId: ulid() });
      await flushBackgroundWork();
      expect(sent.count).toBe(1);
      expect(route).toHaveBeenCalledTimes(1);
      const recovered = await effectRow(catalog.id);
      expect(recovered?.payload).toMatchObject(catalog.payload as JsonObject);
      expect(recovered?.spawnIncarnationId).not.toBe(catalog.spawnIncarnationId);
    } finally {
      route.mockRestore();
    }
  });

  it("sends a resumed first start after its original provision succeeded", async () => {
    const sent = countSends();
    const r = await resumedStart({ provision: "succeeded" });
    expect(sent.count).toBe(1);
    expect((await launch(r)).attemptState).toBe("dispatched");
  });

  it("waits for the original provision across a second pause of a pending resume launch", async () => {
    const sent = countSends();
    const r = await resumedStart({ provision: "pending" });
    const first = await launch(r);
    await pauseTaskExecution(db, {
      taskId: r.scaffold.taskId,
      userId: r.scaffold.userId,
      commandId: `pause-again:${first.id}`,
    });
    await resumeTaskExecution(db, {
      taskId: r.scaffold.taskId,
      userId: r.scaffold.userId,
      commandId: `resume-again:${first.id}`,
    });
    await reconcileAdmittedTaskResumeOwner(db, r.ownerId);
    const second = await launch(r);
    expect(second.id).not.toBe(first.id);
    expect(second).toMatchObject({ state: "pending", dispatchedAt: null });
    expect(sent.count).toBe(0);
  });

  it("fails closed when a resume launch cannot identify its original first start", async () => {
    const unrelated = await unrelatedOwner();
    const sent = countSends();
    const r = await resumedStart({ provision: "pending", ready: false });
    const row = await expectStagedUnsent(r);
    await db
      .update(taskAgentResumeOwners)
      .set({ acceptedLaunch: { requestId: ulid(), firstStart: true } })
      .where(eq(taskAgentResumeOwners.id, r.ownerId));
    restoreReadiness(r);
    await runEffectSweep(db, { effectIds: [row.id], limit: 1 });
    expect(sent.count).toBe(0);
    expect((await effectRow(row.id))?.state).toBe("dead");
    await expectReleased(r, unrelated);
    await expectFencedWithoutReplacement(r);
  });

  it("keeps the hold bound across an in-place transient first-start retry after the first send", async () => {
    const sent = countSends();
    const r = await resumedStart();
    const row = await launch(r);
    expect(sent.count).toBe(1);
    setTestDb(db);
    try {
      await handleRuntimeSignal(
        {
          type: "SpawnFailed",
          agentId: String(r.agentId),
          executionGeneration: row.executionGeneration ?? -1,
          spawnIncarnationId: row.spawnIncarnationId ?? "missing",
          error: "git fetch returned 503",
          errorClass: "transient",
        },
        testSignalContext({
          runtimeId: r.runtime.runtimeId,
          connectionId: r.authority.connectionId,
          sessionAuthority: r.authority,
          signalId: ulid(),
        }),
      );
    } finally {
      setTestDb(null);
    }
    const retried = await effectRow(row.id);
    expect(retried).toMatchObject({ state: "pending", dispatchedAt: null });
    expect(retried?.spawnIncarnationId).not.toBe(row.spawnIncarnationId);
    expect(await owner(r)).toMatchObject({
      state: "launching",
      launchEffectId: row.id,
      successorSpawnIncarnationId: retried?.spawnIncarnationId,
    });
    await db
      .update(taskEffects)
      .set({ availableAt: new Date(0) })
      .where(eq(taskEffects.id, row.id));
    await runEffectSweep(db, { effectIds: [row.id], limit: 1 });
    expect(sent.count).toBe(2);
    expect(await effectRow(row.id)).toMatchObject({
      attemptState: "dispatched",
      spawnIncarnationId: retried?.spawnIncarnationId,
    });
  });

  it("releases the hold when the agent retires before its pending resume launch is sent", async () => {
    const unrelated = await unrelatedOwner();
    const sent = countSends();
    const r = await resumedStart({ ready: false });
    const row = await expectStagedUnsent(r);
    await db
      .update(agents)
      .set({ stopReason: RETIRED_STOP_REASON, intentionalStopAt: new Date() })
      .where(eq(agents.id, r.agentId));
    restoreReadiness(r);
    await runEffectSweep(db, { effectIds: [row.id], limit: 1 });
    expect(sent.count).toBe(0);
    expect((await effectRow(row.id))?.state).toBe("dead");
    await expectReleased(r, unrelated);
  });

  async function expireRetryEpisode(r: Resumed, effectId: string) {
    const firstFailed = new Date(Date.now() - 25 * 60 * 60_000);
    await db
      .update(runtimes)
      .set({ connectedAt: firstFailed })
      .where(eq(runtimes.id, r.runtime.runtimeId));
    await db
      .update(taskEffects)
      .set({ retryAttempts: 5, retryFirstFailedAt: firstFailed, availableAt: new Date(0) })
      .where(eq(taskEffects.id, effectId));
  }

  it("releases the hold when a due resume launch exhausts its 24h retry episode at claim", async () => {
    const unrelated = await unrelatedOwner();
    const sent = countSends();
    const r = await resumedStart({ ready: false });
    const row = await expectStagedUnsent(r);
    await expireRetryEpisode(r, row.id);
    restoreReadiness(r);
    await runEffectSweep(db, { effectIds: [row.id], limit: 1 });
    expect(sent.count).toBe(0);
    expect(await effectRow(row.id)).toMatchObject({ state: "dead" });
    expect((await effectRow(row.id))?.retryGaveUpAt).not.toBeNull();
    await expectReleased(r, unrelated);
  });

  it("releases the hold when a retryable resume launch failure passes the 24h deadline", async () => {
    const unrelated = await unrelatedOwner();
    countSends();
    const r = await resumedStart({ ready: false });
    const row = await expectStagedUnsent(r);
    // The claim lands inside the episode; the retryable failure settles just past its deadline.
    const firstFailed = new Date(Date.now() - 24 * 60 * 60_000 - 60_000);
    await db
      .update(runtimes)
      .set({ connectedAt: firstFailed })
      .where(eq(runtimes.id, r.runtime.runtimeId));
    await db
      .update(taskEffects)
      .set({ retryAttempts: 5, retryFirstFailedAt: firstFailed, availableAt: new Date(0) })
      .where(eq(taskEffects.id, row.id));
    restoreReadiness(r);
    const [claimed] = await claimEffects(db, {
      effectIds: [row.id],
      kinds: ["runtime_spawn"],
      limit: 1,
      now: new Date(firstFailed.getTime() + 24 * 60 * 60_000 - 60_000),
    });
    if (!claimed) throw new Error("resume launch was not claimable");
    expect(
      await failEffect(db, {
        effect: claimed,
        leaseToken: claimed.leaseToken,
        error: "runtime refused before send",
        reconciliation: null,
      }),
    ).toMatchObject({ outcome: "applied", classification: "dead" });
    await expectReleased(r, unrelated);
  });

  it("releases the hold when an inherited recovery request child fails permanently", async () => {
    const unrelated = await unrelatedOwner();
    countSends();
    const r = await resumedStart({
      ready: false,
      firstStart: false,
      payload: { recoveryRequestId: ulid() },
    });
    const row = await expectStagedUnsent(r);
    expect(row.payload).toHaveProperty("recoveryRequestId");
    restoreReadiness(r);
    await runEffectSweep(db, {
      effectIds: [row.id],
      limit: 1,
      handlers: {
        ...EFFECT_HANDLERS,
        runtime_spawn: () => ({ outcome: "compensated", error: "permanent launch refusal" }),
      },
    });
    expect((await effectRow(row.id))?.state).toBe("dead");
    await expectReleased(r, unrelated);
  });
});
