import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import {
  removalPending,
  requestAgentDataRemoval,
  REMOVAL_FORK_HOLD_MS,
} from "@/server/engine/agent-data-removal";
import { removalHeld } from "@/server/engine/agent-data-removal-dispatch";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { resolveTaskState } from "@/server/task-state/resolve";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import { must } from "../helpers/assert";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import { activeAgentsSignal } from "../helpers/runtime-signal";
import { fixtureCodePin } from "../helpers/fixtures";
import { jsonValueSchema } from "@/lib/json-value";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  accountIntegrationProjects,
  accountIntegrations,
  accounts,
  agentDataRemovals,
  agents,
  events,
  forkSpawnAttempts,
  pendingAgentInputs,
  projectSerials,
  runtimes,
  taskAgentResumeOwners,
  taskEffects,
  taskPauseForkCancellations,
  taskStates,
  tasks,
  todos,
} from "@/server/db/schema";
import { mcpForkAgent, recoverForkBatch } from "@/server/engine/plan";
import { claimForkAgentSpawn, settleForkAgentSpawn } from "@/server/engine/lifecycle";
import {
  pauseTaskExecution,
  resumeTaskExecution,
  TaskResumeCapacityError,
  isTaskPauseStop,
} from "@/server/engine/task-pause";
import {
  createForkSpawnReissueJob,
  rearmForkAfterCredentialExpiry,
} from "@/server/engine/fork-spawn-reissue";
import { createForkSlotAdmissionJob } from "@/server/engine/fork-spawn-reissue";
import { dreamWakeBlocksDelivery } from "@/server/engine/dream-wake";
import { readForkBatch, writeForkBatch } from "@/server/engine/fork-batch";
import { flushBackgroundWork } from "@/server/engine/background";
import { wakeRuntimeSlotWaiters } from "@/server/task-state/runtime-slot-wake";
import { lockRuntimeCapacity, runtimeSlotUsageSql } from "@/server/task-state/runtime-capacity";
import * as effectDispatcher from "@/server/task-state/effects/dispatcher";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { settleTaskPauseStopEvidence } from "@/server/runtime/task-pause";
import { completeForkContext, resolveForkContext } from "@/server/runtime/fork-context-waiter";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import * as commands from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeCommandBody } from "@/server/runtime/protocol";
import { buildMcpSession, updateTaskPolicy } from "../helpers/fixtures";
import {
  seedIdleDreamTask,
  dreamAgent,
  restDreamAgents,
  reportDreamSpawned,
} from "../helpers/idle-dream-wake";
import { connectTestRuntime, setRuntimeStateStream } from "../helpers/runtime-fixtures";
import {
  acceptRuntimeCommand,
  checkedSpyOn,
  runSendBoundary,
} from "../helpers/runtime-command-mocks";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

import { getForgeTokenMinter } from "@/server/git/forge-token-minter";
import { GITHUB_APP_OPERATION_PERMISSIONS } from "@/server/git/github-app/operation-permissions";
import { holdLocks } from "../helpers/postgres-lock-probes";
import { observeShortLockTimeout } from "../helpers/postgres-task-state";

vi.mock("@/server/runtime/commands", { spy: true });

describePostgres("paused accepted fork ownership", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let worker: PostgresSession;
  let pauser: PostgresSession;
  const sent: RuntimeCommandBody[] = [];
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "task_pause_fork", schema: { kind: "app" } });
    seed = await env.session("fork fixture");
    worker = await env.session("fork admission and dispatch");
    pauser = await env.session("fork pause command");
  }, 180_000);
  beforeEach(() => {
    checkedSpyOn(commands, "sendRuntimeCommand")
      .mockReset()
      .mockImplementation(acceptRuntimeCommand);
  });
  afterEach(async () => {
    await flushBackgroundWork();
    // The admission jobs claim across tasks in this suite's shared database.
    await seed.db
      .delete(forkSpawnAttempts)
      .where(inArray(forkSpawnAttempts.state, ["waiting_slot", "reissue_pending"]));
    sent.length = 0;
    resetRuntimeConnectionsForTests();
  });
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function fixture(count = 2, rested = false) {
    setTestDb(seed.db);
    const f = await seedIdleDreamTask(seed.db);
    if (!f.worker) throw new Error("missing fork source");
    const authority = registerStubRuntimeSocket(f.runtimeId, []);
    await connectTestRuntime(seed.db, f.runtimeId, { session: authority });
    if (rested) await restDreamAgents(seed.db, [f.worker.id]);
    await seed.db
      .update(runtimes)
      .set({ maxAgents: rested ? 1 : 2 })
      .where(eq(runtimes.id, f.runtimeId));
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sent.push(args[1]);
      });
      const command = args[1];
      if (command.type === "SpawnAgent" && command.forkFrom) {
        await completeForkContext(seed.db, f.runtimeId, {
          attemptId: command.forkFrom.attemptId,
          agentId: Number(command.agentId),
        });
        resolveForkContext(command.forkFrom.attemptId, Number(command.agentId));
      }
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck" as const,
        commandId: "test",
        accepted: true,
      };
    });
    if (count === 0)
      return {
        ...f,
        sourceId: f.worker.id,
        attempts: [] as (typeof forkSpawnAttempts.$inferSelect)[],
        authority,
      };
    const result = await mcpForkAgent(
      seed.db,
      buildMcpSession(f, "coordinator", { requirePlanApproval: false }),
      {
        source_agent_id: f.worker.wireName,
        n: count,
        assignments: Array.from({ length: count }, (_, index) => `cancel destination ${index}`),
        source_assignment: "cancelled source assignment must never run",
      },
    );
    expect(result.forks.map((fork) => fork.status)).toEqual(
      Array.from({ length: count }, () => "waiting"),
    );
    const attempts = await seed.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.taskId, f.taskId))
      .orderBy(forkSpawnAttempts.demandAt, forkSpawnAttempts.demandOrderId);
    expect(attempts).toHaveLength(count);
    expect(await dreamWakeBlocksDelivery(seed.db, f.taskId, f.worker.id)).toBe(true);
    return { ...f, sourceId: f.worker.id, attempts, authority };
  }
  function command(f: Fixture, action: string) {
    return { taskId: f.taskId, userId: f.userId, commandId: `${action}:${ulid()}` };
  }
  async function ready(f: Fixture) {
    await seed.db.transaction(async (tx) => {
      await tx.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, f.runtimeId));
      await wakeRuntimeSlotWaiters(tx, f.runtimeId);
    });
    const job = createForkSlotAdmissionJob(worker.db);
    const [item] = await job.claim(worker.db, { limit: 1 });
    if (!item) throw new Error("missing leased fork admission");
    expect(item.taskId, "fork admission claimed another test's task").toBe(f.taskId);
    return { job, item };
  }
  /** Give the repository a GitHub App credential, the only kind that a reissue can renew. */
  async function installAppCredential(f: Fixture) {
    await seed.db
      .delete(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.projectId, f.projectId));
    await seed.db.insert(accountIntegrations).values({
      id: ulid(),
      accountId: f.accountId,
      provider: "github_app",
      externalId: String(f.sourceId),
      displayName: "Fork installation",
      config: {
        targetLogin: "o",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: null,
        capabilities: {
          events: null,
          appPermissions: null,
          permissions: GITHUB_APP_OPERATION_PERMISSIONS.push,
          checkedAt: new Date().toISOString(),
        },
      },
      coverage: [{ repoId: "123", key: "o/r", fullName: "o/r" }],
    });
    return vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementation(() =>
      Promise.resolve({
        token: "installation token",
        expiresAt: new Date(Date.now() + 3_600_000),
        permissions: { contents: "read", metadata: "read" },
        repositoryIds: [123],
        repositorySelection: "selected",
      }),
    );
  }
  /** Start the fork, then report that its captured start died of an expired credential. */
  async function expireForkCredential(f: Fixture) {
    const { job, item } = await ready(f);
    await job.run(item);
    const [root] = await seed.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, item.attemptId));
    if (!root) throw new Error("missing captured root");
    expect(root.state).toBe("captured");
    await seed.db.transaction(async (tx) => {
      await lockRuntimeCapacity(tx, f.runtimeId);
      await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update");
      const [a] = await tx.select().from(agents).where(eq(agents.id, root.agentId)).for("update");
      await tx
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.attemptId, root.attemptId))
        .for("update");
      if (!a) throw new Error("missing replacement target");
      const failed = await appendAndProjectAgentLifecycle(tx, {
        taskId: f.taskId,
        agentId: a.id,
        previousLifecycleEventId: a.lastLifecycleEventId,
        subjectAlreadyLocked: true,
        dedupeKey: `expired-fork:${ulid()}`,
        source: "runtime",
        payload: {
          type: "AgentLifecycleSpawnFailed",
          agentId: a.id,
          runtimeId: f.runtimeId,
          executionGeneration: root.generation,
          spawnIncarnationId: root.incarnation,
          error: "expired installation token",
        },
      });
      await rearmForkAfterCredentialExpiry(tx, {
        attempt: root,
        spawnFailed: failed.event,
        signalId: ulid(),
        now: new Date(),
      });
    });
    return root;
  }
  it("settles a permanent fork failure only once when reconciliation races dispatch settlement", async () => {
    const f = await fixture(1);
    const { job, item } = await ready(f);
    const errorRecorded = barrier();
    const releaseAcknowledgement = barrier();
    const streamEpoch = crypto.randomUUID();
    await setRuntimeStateStream(seed.db, f.runtimeId, { epoch: streamEpoch, sequence: 0 });
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      const body = args[1];
      if (body.type === "SpawnAgent" && body.forkFrom) {
        const input = {
          attemptId: body.forkFrom.attemptId,
          agentId: Number(body.agentId),
          error: "session capture failed",
        };
        await completeForkContext(seed.db, f.runtimeId, input);
        errorRecorded.release();
        await releaseAcknowledgement.wait;
      }
      return ack;
    });
    const failure = executeDueWorkItem(job, item);
    const captured = Promise.race([
      errorRecorded.wait,
      failure.then(() => {
        throw new Error("fork admission completed before the dispatch barrier");
      }),
    ]);
    try {
      await captured;
      const preFailure = await dreamAgent(seed.db, item.agentId);
      const [attempt] = await seed.db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.attemptId, item.attemptId));
      expect(attempt).toMatchObject({
        state: "dispatching",
        captureError: "session capture failed",
      });
      expect(
        await seed.db
          .select()
          .from(agentDataRemovals)
          .where(eq(agentDataRemovals.agentId, item.agentId)),
      ).toEqual([]);
      expect(
        await reconcileActiveAgents(pauser.db, {
          runtimeId: f.runtimeId,
          authority: f.authority,
          signal: activeAgentsSignal(
            [
              {
                agentId: String(item.agentId),
                state: "working",
                pid: 4242,
                executionGeneration: preFailure.executionGeneration,
                spawnIncarnationId: item.incarnation,
              },
            ],
            f.authority.connectionId,
            { streamEpoch, stateSequenceHighWater: 1 },
          ),
        }),
      ).toMatchObject({ accepted: true });
      expect(
        await seed.db
          .select()
          .from(agentDataRemovals)
          .where(eq(agentDataRemovals.agentId, item.agentId)),
      ).toMatchObject([{ runtimeId: f.runtimeId, scope: "agent" }]);
      expect(await dreamAgent(seed.db, item.agentId)).toMatchObject({
        state: "errored",
        pid: null,
        forkCleanupAttemptId: null,
      });
      expect(
        await seed.db
          .select()
          .from(forkSpawnAttempts)
          .where(eq(forkSpawnAttempts.attemptId, item.attemptId)),
      ).toMatchObject([{ state: "failed", dueAt: null, claimToken: null, claimUntil: null }]);
    } finally {
      releaseAcknowledgement.release();
      await failure;
    }
    expect(
      await seed.db
        .select()
        .from(agentDataRemovals)
        .where(eq(agentDataRemovals.agentId, item.agentId)),
    ).toHaveLength(1);
    expect(
      vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, body]) => body)
        .filter((body) => body.type === "StopAgent" && body.agentId === String(item.agentId)),
    ).toEqual([]);
  });

  it.each(["reported", "absent with retry scheduled", "absent and eligible to resume"])(
    "preserves a captured fork while its settlement waits (%s)",
    async (snapshot) => {
      const reported = snapshot === "reported";
      const resumes = snapshot === "absent and eligible to resume";
      const f = await fixture(0);
      await seed.db.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, f.runtimeId));
      await seed.db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.taskId));
      const streamEpoch = crypto.randomUUID();
      await setRuntimeStateStream(seed.db, f.runtimeId, { epoch: streamEpoch, sequence: 0 });
      const recorded = barrier();
      const acknowledge = barrier();
      const observed: { fork: { agentId: number; attemptId: string } | null } = { fork: null };
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        const ack = await acceptRuntimeCommand(...args);
        const body = args[1];
        if (body.type === "SpawnAgent" && body.forkFrom) {
          const owner = { agentId: Number(body.agentId), attemptId: body.forkFrom.attemptId };
          await completeForkContext(seed.db, f.runtimeId, owner);
          observed.fork = owner;
          recorded.release();
          await acknowledge.wait;
        }
        return ack;
      });
      const launching = mcpForkAgent(
        worker.db,
        buildMcpSession(f, "coordinator", { requirePlanApproval: false }),
        {
          source_agent_id: must(f.worker, "fork source").wireName,
          n: 1,
          assignments: ["start a captured fork"],
        },
      );
      const arrived = Promise.race([
        recorded.wait,
        launching.then(() => {
          throw new Error("fork admission completed before the capture barrier");
        }),
      ]);
      try {
        await arrived;
        const owner = must(observed.fork, "captured fork");
        const prior = await dreamAgent(seed.db, owner.agentId);
        expect(prior).toMatchObject({ forkCleanupAttemptId: owner.attemptId, pid: null });
        if (snapshot === "absent with retry scheduled") {
          await seed.db
            .update(agents)
            .set({
              retryNotBefore: new Date("2031-01-01T00:00:00.000Z"),
              retryReason: "network",
            })
            .where(eq(agents.id, owner.agentId));
        }
        expect(
          await reconcileActiveAgents(pauser.db, {
            runtimeId: f.runtimeId,
            authority: f.authority,
            signal: activeAgentsSignal(
              reported
                ? [
                    {
                      agentId: String(owner.agentId),
                      state: "working",
                      pid: 4321,
                      executionGeneration: prior.executionGeneration,
                      spawnIncarnationId: must(prior.turnIncarnationId, "fork incarnation"),
                    },
                  ]
                : [],
              f.authority.connectionId,
              { streamEpoch, stateSequenceHighWater: 1 },
            ),
          }),
        ).toMatchObject({ accepted: true });
        const current = await dreamAgent(seed.db, owner.agentId);
        expect(current).toMatchObject({
          forkCleanupAttemptId: null,
          sessionId: prior.sessionId,
          executionGeneration: prior.executionGeneration,
          intentionalStopAt: null,
          state: reported ? "working" : "unknown",
          pid: reported ? 4321 : null,
        });
        if (resumes) {
          expect(current.turnIncarnationId).not.toBe(prior.turnIncarnationId);
          const sends = vi
            .mocked(sendRuntimeCommand)
            .mock.calls.map(([, body]) => body)
            .filter((body) => body.type === "SpawnAgent" && body.agentId === String(owner.agentId));
          expect(sends).toMatchObject([
            { forkFrom: { attemptId: owner.attemptId } },
            { spawnIncarnationId: current.turnIncarnationId, sessionId: prior.sessionId },
          ]);
        } else {
          expect(current.turnIncarnationId).toBe(prior.turnIncarnationId);
        }
        expect(
          await seed.db
            .select()
            .from(forkSpawnAttempts)
            .where(eq(forkSpawnAttempts.attemptId, owner.attemptId)),
        ).toMatchObject([{ state: "captured" }]);
        expect(
          await seed.db
            .select()
            .from(agentDataRemovals)
            .where(eq(agentDataRemovals.agentId, owner.agentId)),
        ).toEqual([]);
      } finally {
        acknowledge.release();
        await launching;
      }
      expect((await launching).forks).toMatchObject([{ status: "spawned" }]);
      expect(
        await seed.db
          .select({ runtimeId: tasks.runtimeId })
          .from(tasks)
          .where(eq(tasks.id, f.taskId)),
      ).toEqual([{ runtimeId: f.runtimeId }]);
    },
  );

  function requestSourceRemoval(db: AppDb, f: Fixture) {
    return db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, f.sourceId))
        .for("update");
      await requestAgentDataRemoval(tx, [
        { agentId: f.sourceId, runtimeId: f.runtimeId, scope: "checkout" },
      ]);
    });
  }

  it("refuses a new fork when removal commits first", async () => {
    const f = await fixture(0);
    const gate = gateBeforeCommit(pauser);
    const marking = requestSourceRemoval(gate.db, f);
    const markSettled = Promise.allSettled([marking]);
    let fork: ReturnType<typeof mcpForkAgent> | undefined;
    let forkSettled:
      | Promise<PromiseSettledResult<Awaited<ReturnType<typeof mcpForkAgent>>>[]>
      | undefined;
    try {
      await gate.entered;
      fork = mcpForkAgent(
        worker.db,
        buildMcpSession(f, "coordinator", { requirePlanApproval: false }),
        {
          source_agent_id: f.worker?.wireName ?? "missing",
          n: 1,
          assignments: ["copy session"],
        },
      );
      forkSettled = Promise.allSettled([fork]);
      await env.waitUntilBlocked(worker, { operation: fork });
    } finally {
      gate.release();
      await Promise.all([markSettled, forkSettled]);
    }
    await expect(fork).rejects.toThrow("checkout is being removed");
    expect(
      await seed.db.select().from(forkSpawnAttempts).where(eq(forkSpawnAttempts.taskId, f.taskId)),
    ).toEqual([]);
  });

  it.each([false, true])(
    "settles a fork queued before removal (source needs a start: %s)",
    async (rested) => {
      const f = await fixture(1, rested);
      await requestSourceRemoval(pauser.db, f);
      const row = await removalPending(seed.db, f.runtimeId, f.sourceId);
      if (!row) throw new Error("source removal missing");
      expect(await removalHeld(seed.db, row)).toBe(true);
      const { job, item } = await ready(f);
      const outcome = await job.run(item);
      const [attempt] = await seed.db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.attemptId, item.attemptId));
      expect(outcome).toMatchObject({ next: null });
      expect(attempt).toMatchObject(
        rested
          ? {
              state: "failed",
              captureError: "cannot fork while the source agent's checkout is being removed",
            }
          : { state: "captured" },
      );
      expect(sent.filter((command) => command.type === "SpawnAgent")).toHaveLength(rested ? 0 : 1);
      expect(await removalHeld(seed.db, row)).toBe(false);
    },
  );

  it.each(["waiting_slot", "dispatching"] as const)(
    "holds only a possibly sent fork when closing: %s",
    async (forkState) => {
      const f = await fixture(1);
      const current = await resolveTaskState(seed.db, f.taskId);
      if (!current) throw new Error("fork task missing");
      await seed.db
        .update(forkSpawnAttempts)
        .set({ state: forkState })
        .where(eq(forkSpawnAttempts.taskId, f.taskId));
      await claimTaskCloseTransition(seed.db, f.taskId, {
        status: "completed",
        cause: "user",
        commandId: ulid(),
        ingress: "browser",
        expectedRevision: current.revision,
        eagerDevNotification: false,
      });
      await requestSourceRemoval(pauser.db, f);
      const row = await removalPending(seed.db, f.runtimeId, f.sourceId);
      if (!row) throw new Error("source removal missing");
      expect(await removalHeld(seed.db, row)).toBe(forkState === "dispatching");
      expect(
        await removalHeld(seed.db, row, new Date(row.createdAt.getTime() + REMOVAL_FORK_HOLD_MS)),
      ).toBe(false);
    },
  );

  it("keeps a capacity-requeued fork when an earlier settlement reports stale", async () => {
    const f = await fixture(1);
    const waiting = must(f.attempts[0], "waiting fork");
    const source = await dreamAgent(seed.db, f.sourceId);
    await seed.db.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, f.runtimeId));
    const claim = await claimForkAgentSpawn(worker.db, {
      forkAgentId: waiting.agentId,
      source,
      attempt: waiting,
    });
    if (claim === "stale") throw new Error("fork admission was superseded");
    expect(claim.waitingForSlot).toBe(false);
    const [admitted] = await seed.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, claim.attemptId));
    expect(admitted?.state).toBe("dispatching");

    await seed.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, f.runtimeId));
    const requeued = await claimForkAgentSpawn(pauser.db, {
      forkAgentId: waiting.agentId,
      source,
      attempt: must(admitted, "admitted fork"),
    });
    expect(requeued).toMatchObject({
      waitingForSlot: true,
      slotWaitMessage: "waiting for a free agent slot",
      attemptId: claim.attemptId,
      spawnIncarnationId: claim.spawnIncarnationId,
    });
    const attemptsBefore = await seed.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.agentId, waiting.agentId));
    const ownerBefore = await dreamAgent(seed.db, waiting.agentId);
    expect(attemptsBefore).toMatchObject([{ state: "waiting_slot" }]);
    expect(ownerBefore.forkCleanupAttemptId).toBe(claim.attemptId);

    await expect(
      settleForkAgentSpawn(worker.db, { claim, outcome: Promise.resolve({ kind: "stale" }) }),
    ).resolves.toBe("queued");

    expect(
      await seed.db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.agentId, waiting.agentId)),
    ).toEqual(attemptsBefore);
    expect(await dreamAgent(seed.db, waiting.agentId)).toEqual(ownerBefore);
    expect(
      await seed.db
        .select()
        .from(agentDataRemovals)
        .where(eq(agentDataRemovals.agentId, waiting.agentId)),
    ).toEqual([]);
  });

  it("keeps a captured fork when the SpawnAgent answer is lost", async () => {
    const f = await fixture(0);
    await seed.db.update(runtimes).set({ maxAgents: null }).where(eq(runtimes.id, f.runtimeId));
    await seed.db.update(tasks).set({ runtimeId: null }).where(eq(tasks.id, f.taskId));
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      const body = args[1];
      if (body.type === "SpawnAgent" && body.forkFrom) {
        await completeForkContext(seed.db, f.runtimeId, {
          attemptId: body.forkFrom.attemptId,
          agentId: Number(body.agentId),
        });
        throw new CommandAckLostError({
          runtimeId: f.runtimeId,
          commandId: ack.commandId,
          commandType: "SpawnAgent",
          dispatchedAt: new Date(),
          message: "runtime answer lost after capture",
        });
      }
      return ack;
    });
    const result = await mcpForkAgent(
      worker.db,
      buildMcpSession(f, "coordinator", { requirePlanApproval: false }),
      {
        source_agent_id: must(f.worker, "fork source").wireName,
        n: 1,
        assignments: ["keep the captured fork"],
      },
    );
    expect(result.forks).toMatchObject([{ status: "spawned" }]);
    const [attempt] = await seed.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.taskId, f.taskId));
    const retained = must(attempt, "captured attempt");
    expect(retained).toMatchObject({ state: "captured", captureError: null });
    expect(await dreamAgent(seed.db, retained.agentId)).toMatchObject({
      forkCleanupAttemptId: null,
      intentionalStopAt: null,
      runtimeId: f.runtimeId,
    });
    expect(
      await seed.db
        .select()
        .from(agentDataRemovals)
        .where(eq(agentDataRemovals.agentId, retained.agentId)),
    ).toEqual([]);
    expect(
      await seed.db
        .select({ runtimeId: tasks.runtimeId })
        .from(tasks)
        .where(eq(tasks.id, f.taskId)),
    ).toEqual([{ runtimeId: f.runtimeId }]);
  });

  async function usage(f: Fixture) {
    return (
      await seed.db.execute<{ used: number }>(
        sql`SELECT ${runtimeSlotUsageSql(f.runtimeId)} AS used`,
      )
    ).rows[0]?.used;
  }
  async function assertCancelled(f: Fixture, attempts = f.attempts) {
    for (const original of attempts) {
      const [attempt] = await seed.db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.attemptId, original.attemptId));
      expect(attempt).toMatchObject({
        state: "cancelled",
        captureError: "cancelled: task paused",
        claimToken: null,
        claimUntil: null,
        dueAt: null,
        retryAttempts: 0,
      });
      const agent = await dreamAgent(seed.db, original.agentId);
      expect(agent).toMatchObject({
        stopReason: "retired",
        forkCleanupAttemptId: null,
        executionGeneration: original.generation,
        turnIncarnationId: original.incarnation,
      });
      expect(agent.intentionalStopAt).not.toBeNull();
      const assignments = await seed.db
        .select()
        .from(todos)
        .where(and(eq(todos.targetAgentId, agent.id), eq(todos.kind, "assignment")));
      expect(assignments).toHaveLength(1);
      expect(assignments[0]).toMatchObject({
        completed: true,
        resolution: "cancelled: task paused",
      });

      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.targetAgentId, agent.id)),
      ).toEqual([]);
      expect(
        await seed.db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.agentId, agent.id)),
      ).toEqual([]);
    }
    expect(await dreamWakeBlocksDelivery(seed.db, f.taskId, f.sourceId)).toBe(false);
    expect(await seed.db.select().from(todos).where(eq(todos.targetAgentId, f.sourceId))).toEqual(
      [],
    );
    for (const batchId of new Set(attempts.map((a) => a.batchId))) {
      if (!batchId) throw new Error("missing durable fork batch");
      const batch = await readForkBatch(seed.db, batchId);
      expect(batch?.effect.state).toBe("succeeded");
      expect(batch?.batch).toMatchObject({
        sourceAssignmentCancelled: true,
        sourceReserved: false,
      });
      expect(batch?.batch.sourceAssignment).toBeUndefined();
      expect(new Set(batch?.batch.cancelledRootAttemptIds)).toEqual(
        new Set(attempts.filter((a) => a.batchId === batchId).map((a) => a.rootAttemptId)),
      );
    }
    const ledger = await seed.db
      .select()
      .from(taskPauseForkCancellations)
      .where(eq(taskPauseForkCancellations.taskId, f.taskId));
    expect(ledger).toHaveLength(attempts.length);
    expect(new Set(ledger.map((row) => row.rootAttemptId)).size).toBe(attempts.length);
  }
  async function exactExit(f: Fixture, agentId: number) {
    await seed.db.transaction(async (tx) => {
      await lockRuntimeCapacity(tx, f.runtimeId);
      await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update");
      await tx.select().from(taskStates).where(eq(taskStates.taskId, f.taskId)).for("update");
      const [agent] = await tx.select().from(agents).where(eq(agents.id, agentId)).for("update");
      if (!agent?.turnIncarnationId) throw new Error("missing exact physical identity");
      const fact = await appendAndProjectAgentLifecycle(tx, {
        taskId: f.taskId,
        agentId,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        subjectAlreadyLocked: true,
        dedupeKey: `fork-pause-exit:${ulid()}`,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId,
          runtimeId: f.runtimeId,
          executionGeneration: agent.executionGeneration,
          spawnIncarnationId: agent.turnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      });
      const stops = await tx
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.taskId, f.taskId),
            eq(taskEffects.effectKind, "runtime_stop"),
            eq(taskEffects.agentId, String(agentId)),
          ),
        )
        .for("update");
      const pauseStops = stops.filter((effect) => {
        const payload = jsonValueSchema.safeParse(effect.payload);
        return payload.success && isTaskPauseStop(payload.data);
      });
      if (pauseStops.length === 0) throw new Error("missing retained pause stop");
      for (const effect of pauseStops)
        await settleTaskPauseStopEvidence(tx, effect, { kind: "exited", id: fact.event.id });
    });
  }

  function afterDispatchMarker(attempt: typeof forkSpawnAttempts.$inferSelect) {
    const entered = barrier();
    const released = barrier();
    let armed = true;
    const db = new Proxy(worker.db, {
      get(source, property, receiver): AppDb[keyof AppDb] {
        if (property !== "transaction")
          return Reflect.get(source, property, receiver) as AppDb[keyof AppDb];
        return async <T>(body: (tx: never) => Promise<T>): Promise<T> => {
          const result = await worker.db.transaction((tx) => body(tx as never));
          if (armed) {
            const agent = await dreamAgent(worker.db, attempt.agentId);
            if (
              agent.processUnconfirmedAt !== null &&
              agent.processUnconfirmedIncarnationId === attempt.incarnation
            ) {
              armed = false;
              entered.release();
              await released.wait;
            }
          }
          return result;
        };
      },
    }) as AppDb;
    return {
      db,
      entered: entered.wait,
      release: () => {
        released.release();
      },
    };
  }
  async function reachedBeforeFinish(entered: Promise<void>, operation: PromiseLike<object>) {
    await Promise.race([
      entered,
      Promise.resolve(operation).then(() => {
        throw new Error("fork operation completed before its send barrier");
      }),
    ]);
  }

  it("offline preflight counts queued fork attempts and deferred source batches", async () => {
    await fixture(2, true);
  });

  it.each(["before_marker", "after_marker"] as const)(
    "pause wins at the %s direct fork send fence",
    async (boundary) => {
      const f = await fixture(1);
      const { item } = await ready(f);
      const sendEntered = barrier();
      const sendReleased = barrier();
      const markGate = afterDispatchMarker(item);
      const job = createForkSlotAdmissionJob(boundary === "after_marker" ? markGate.db : worker.db);
      if (boundary === "before_marker") {
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          if (args[1].type === "SpawnAgent" && args[1].forkFrom) {
            sendEntered.release();
            await sendReleased.wait;
          }
          await runSendBoundary(args, () => {
            sent.push(args[1]);
          });
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck" as const,
            commandId: "test",
            accepted: true,
          };
        });
      }
      const running = job.run(item);
      const drained = Promise.allSettled([running]);
      const pauseGate = gateBeforeCommit(pauser);
      let pause: ReturnType<typeof pauseTaskExecution> | undefined;
      let pauseDrained: Promise<object> | undefined;
      try {
        await reachedBeforeFinish(
          boundary === "after_marker" ? markGate.entered : sendEntered.wait,
          running,
        );
        const marked = await dreamAgent(seed.db, item.agentId);
        expect(marked.processUnconfirmedAt === null).toBe(boundary === "before_marker");
        pause = pauseTaskExecution(pauseGate.db, command(f, "pause-at-fence"));
        pauseDrained = Promise.allSettled([pause]);
        await pauseGate.entered;
        sendReleased.release();
        markGate.release();
        expect(await env.waitUntilBlocked(worker, { operation: running })).toContain(pauser.pid);
      } finally {
        pauseGate.release();
        sendReleased.release();
        markGate.release();
        await pauseDrained;
        await drained;
      }
      await pause;
      await running;
      await assertCancelled(f);
      expect(sent.filter((c) => c.type === "SpawnAgent")).toEqual([]);
      const destination = await dreamAgent(seed.db, item.agentId);
      expect(destination.stopReason).toBe("retired");
      expect(destination.errorType).toBeNull();
      if (boundary === "after_marker") {
        expect(destination.processUnconfirmedIncarnationId).toBe(item.incarnation);
        expect(await usage(f)).toBe(3);
        await exactExit(f, item.agentId);
        expect(await usage(f)).toBe(2);
      }
      const notices = await seed.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.taskId), sql`${events.dedupeKey} LIKE 'fork-failed:%'`));
      expect(notices).toEqual([]);
    },
  );

  it("wire-send wins before pause: late capture cannot release exact occupancy or enqueue source work", async () => {
    const f = await fixture(1);
    const { job, item } = await ready(f);
    const onWire = barrier();
    const ackReleased = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      await runSendBoundary(args, () => {
        sent.push(args[1]);
      });
      const command = args[1];
      if (command.type === "SpawnAgent" && command.forkFrom) {
        onWire.release();
        await ackReleased.wait;
      }
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck" as const,
        commandId: "test",
        accepted: true,
      };
    });
    const running = job.run(item);
    const drained = Promise.allSettled([running]);
    try {
      await reachedBeforeFinish(onWire.wait, running);
      await pauseTaskExecution(pauser.db, command(f, "pause-after-wire"));
      await assertCancelled(f);
      expect(
        sent.filter((c) => c.type === "SpawnAgent" && c.agentId === String(item.agentId)),
      ).toHaveLength(1);
      expect(await usage(f)).toBe(3);
      await completeForkContext(worker.db, f.runtimeId, {
        attemptId: item.attemptId,
        agentId: item.agentId,
      });
      await completeForkContext(worker.db, f.runtimeId, {
        attemptId: item.attemptId,
        agentId: item.agentId,
        error: "late failure",
      });
      resolveForkContext(item.attemptId, item.agentId);
    } finally {
      ackReleased.release();
      await drained;
    }
    await running;
    await assertCancelled(f);
    expect(await usage(f)).toBe(3);
    await exactExit(f, item.agentId);
    expect(await usage(f)).toBe(2);
    expect(sent.filter((c) => c.type === "SendInput")).toEqual([]);
  });

  it("resume reports cancellations once even when its remembered ordinary set is empty", async () => {
    const f = await fixture(2, true);
    await restDreamAgents(seed.db, [f.coordinator.id]);
    await pauseTaskExecution(pauser.db, command(f, "pause-empty"));
    await assertCancelled(f);
    expect(
      await seed.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.taskId, f.taskId)),
    ).toEqual([]);
    expect(await usage(f)).toBe(0);
    const resume = command(f, "resume-empty");
    await resumeTaskExecution(pauser.db, resume);
    await resumeTaskExecution(worker.db, resume);
    const noticeRows = await seed.db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, f.taskId),
          eq(pendingAgentInputs.kind, "fork_failure_notice"),
        ),
      );
    expect(noticeRows).toHaveLength(1);
    for (const a of f.attempts)
      expect(noticeRows[0]?.payload).toContain((await dreamAgent(seed.db, a.agentId)).wireName);
    expect(await usage(f)).toBe(0);
    expect(sent.filter((c) => c.type === "SpawnAgent")).toEqual([]);
  });

  it.each([false, true])(
    "goal Resume routes same-wire notices, missing coordinator=%s",
    async (missing) => {
      const goal = await fixture(0);
      await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal", requirePlanApproval: false });
      const children = [await fixture(2), await fixture(2)];
      for (const [index, c] of children.entries())
        await seed.db
          .update(tasks)
          .set({
            projectId: goal.projectId,
            ...(await fixtureCodePin(seed.db, goal.projectId)),
            number: index + 2,
            slug: `notice-child-${index}`,
            goalTaskId: goal.taskId,
            parentTaskId: goal.taskId,
            relatedTaskId: goal.taskId,
          })
          .where(eq(tasks.id, c.taskId));
      await seed.db
        .update(projectSerials)
        .set({ value: 3 })
        .where(and(eq(projectSerials.projectId, goal.projectId), eq(projectSerials.kind, "task")));
      const [first, second] = children;
      if (!first || !second) throw new Error("missing notice children");
      const names = async (c: Fixture) =>
        Promise.all(c.attempts.map(async (a) => (await dreamAgent(seed.db, a.agentId)).wireName));
      expect((await names(first)).sort()).toEqual((await names(second)).sort());
      const sweep = vi.spyOn(effectDispatcher, "runEffectSweep").mockResolvedValue({
        claimed: 0,
        completed: 0,
        failed: 0,
        ambiguous: 0,
        notImplemented: 0,
        lostLease: 0,
      });
      try {
        await pauseTaskExecution(pauser.db, command(goal, "pause-goal-notices"));
        for (const c of [goal, ...children]) {
          await exactExit(c, c.coordinator.id);
          await exactExit(c, c.sourceId);
        }
        const [already] = await seed.db
          .select()
          .from(taskPauseForkCancellations)
          .where(eq(taskPauseForkCancellations.taskId, first.taskId));
        if (!already) throw new Error("missing cancellation receipt");
        await seed.db
          .update(taskPauseForkCancellations)
          .set({
            notificationId: "already-notified",
            noticeEnqueuedAt: new Date("2026-01-01T00:00:00Z"),
          })
          .where(
            and(
              eq(taskPauseForkCancellations.pauseEventId, already.pauseEventId),
              eq(taskPauseForkCancellations.rootAttemptId, already.rootAttemptId),
            ),
          );
        const receipts = () =>
          seed.db
            .select()
            .from(taskPauseForkCancellations)
            .where(sql`${taskPauseForkCancellations.taskId} IN (${first.taskId}, ${second.taskId})`)
            .orderBy(taskPauseForkCancellations.taskId, taskPauseForkCancellations.rootAttemptId);
        const notices = () =>
          seed.db
            .select()
            .from(pendingAgentInputs)
            .where(
              and(
                sql`${pendingAgentInputs.taskId} IN (${goal.taskId}, ${first.taskId}, ${second.taskId})`,
                eq(pendingAgentInputs.kind, "fork_failure_notice"),
              ),
            )
            .orderBy(pendingAgentInputs.taskId);
        const domain = async () => ({
          states: await seed.db
            .select()
            .from(taskStates)
            .where(sql`${taskStates.taskId} IN (${goal.taskId}, ${first.taskId}, ${second.taskId})`)
            .orderBy(taskStates.taskId),
          owners: await seed.db
            .select()
            .from(taskAgentResumeOwners)
            .where(
              sql`${taskAgentResumeOwners.taskId} IN (${goal.taskId}, ${first.taskId}, ${second.taskId})`,
            )
            .orderBy(taskAgentResumeOwners.id),
          effects: await seed.db
            .select()
            .from(taskEffects)
            .where(
              sql`${taskEffects.taskId} IN (${goal.taskId}, ${first.taskId}, ${second.taskId})`,
            )
            .orderBy(taskEffects.id),
        });
        const beforeDomain = await domain();
        const before = await receipts();
        if (missing)
          await seed.db
            .update(agents)
            .set({ wireName: "missing-coordinator" })
            .where(eq(agents.id, second.coordinator.id));
        await seed.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, goal.runtimeId));
        await expect(
          resumeTaskExecution(pauser.db, command(goal, "refuse-goal-notices")),
        ).rejects.toBeInstanceOf(TaskResumeCapacityError);
        expect(await receipts()).toEqual(before);
        expect(await notices()).toEqual([]);
        expect(await domain()).toEqual(beforeDomain);
        await seed.db
          .update(runtimes)
          .set({ maxAgents: null })
          .where(eq(runtimes.id, goal.runtimeId));
        const resume = command(goal, "resume-goal-notices");
        if (missing) {
          await expect(resumeTaskExecution(pauser.db, resume)).rejects.toMatchObject({
            code: "invalid_state",
          });
          expect(await receipts()).toEqual(before);
          expect(await notices()).toEqual([]);
          expect(await domain()).toEqual(beforeDomain);
          for (const c of [goal, ...children]) {
            const [state] = await seed.db
              .select()
              .from(taskStates)
              .where(eq(taskStates.taskId, c.taskId));
            expect(state?.pausedAt).not.toBeNull();
            const remembered = await seed.db
              .select()
              .from(taskAgentResumeOwners)
              .where(eq(taskAgentResumeOwners.taskId, c.taskId));
            expect(remembered.every((o) => o.state === "remembered")).toBe(true);
          }
          return;
        }
        await resumeTaskExecution(pauser.db, resume);
        const delivered = await notices();
        expect(delivered).toHaveLength(2);
        expect(delivered.some((n) => n.taskId === goal.taskId)).toBe(false);
        expect(delivered.find((n) => n.taskId === first.taskId)?.payload).not.toContain(
          already.wireName,
        );
        for (const c of children) {
          const notice = delivered.find((n) => n.taskId === c.taskId);
          expect(notice?.targetAgentId).toBe(c.coordinator.id);
          expect(notice?.notificationId).toBe(`pause-forks:${resume.commandId}:${c.taskId}`);
          const own = (await receipts()).filter(
            (r) => r.taskId === c.taskId && r.notificationId !== "already-notified",
          );
          expect(
            own.every(
              (r) => r.notificationId === notice?.notificationId && r.noticeEnqueuedAt !== null,
            ),
          ).toBe(true);
          for (const r of own) expect(notice?.payload).toContain(r.wireName);
        }
        expect(
          (await receipts()).find((r) => r.rootAttemptId === already.rootAttemptId),
        ).toMatchObject({
          notificationId: "already-notified",
          noticeEnqueuedAt: new Date("2026-01-01T00:00:00Z"),
        });
        const after = await receipts();
        await resumeTaskExecution(worker.db, resume);
        await resumeTaskExecution(worker.db, command(goal, "noop-goal-notices"));
        expect(await notices()).toEqual(delivered);
        expect(await receipts()).toEqual(after);
      } finally {
        sweep.mockRestore();
      }
    },
  );

  async function armPairedWake(f: Fixture) {
    const { job, item } = await ready(f);
    await job.run(item);
    await flushBackgroundWork();
    const repairs = await seed.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.taskId),
          eq(taskEffects.effectKind, "db_repair"),
          sql`${taskEffects.payload}->'dreamWake'->>'agentId'=${String(f.sourceId)}`,
        ),
      );
    expect(repairs).toHaveLength(1);
    await runEffectSweep(worker.db, {
      kinds: ["db_repair"],
      effectIds: repairs.map((row) => row.id),
    });
    const requests = await seed.db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "agent_spawn_request")),
      );
    if (requests.length)
      await runEffectSweep(worker.db, {
        kinds: ["agent_spawn_request"],
        effectIds: requests.map((row) => row.id),
      });
    const [child] = await seed.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.taskId),
          eq(taskEffects.effectKind, "runtime_wake"),
          eq(taskEffects.agentId, String(f.sourceId)),
        ),
      );
    if (!child) throw new Error("missing admitted paired source wake child");
    expect(child.dispatchedAt).toBeNull();
    return child;
  }

  it.each(["unsent", "marked_before_wire", "wire_sent"] as const)(
    "pause cancels paired source wake nonphysical holds without erasing %s evidence",
    async (stage) => {
      const f = await fixture(1, true);
      const child = await armPairedWake(f);
      const arrived = barrier();
      const released = barrier();
      let sweep: ReturnType<typeof runEffectSweep> | undefined;
      let drained: Promise<object> | undefined;
      let pause: ReturnType<typeof pauseTaskExecution> | undefined;
      let pauseDrained: Promise<object> | undefined;
      const pauseGate = gateBeforeCommit(pauser);
      if (stage === "wire_sent") {
        vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
          await runSendBoundary(args, () => {
            sent.push(args[1]);
          });
          if (args[1].type === "SpawnAgent" && !args[1].forkFrom) {
            arrived.release();
            await released.wait;
          }
          return {
            v: RUNTIME_PROTOCOL_VERSION,
            kind: "commandAck" as const,
            commandId: "test",
            accepted: true,
          };
        });
      }
      try {
        if (stage !== "unsent") {
          sweep = runEffectSweep(worker.db, {
            kinds: ["runtime_wake"],
            effectIds: [child.id],
            ...(stage === "marked_before_wire"
              ? {
                  afterRuntimeDispatchMarked: async () => {
                    arrived.release();
                    await released.wait;
                  },
                }
              : {}),
          });
          drained = Promise.allSettled([sweep]);
          await reachedBeforeFinish(arrived.wait, sweep);
        }
        pause = pauseTaskExecution(
          stage === "marked_before_wire" ? pauseGate.db : pauser.db,
          command(f, "pause-paired-wake"),
        );
        pauseDrained = Promise.allSettled([pause]);
        if (stage === "marked_before_wire") {
          await pauseGate.entered;
          released.release();
          expect(await env.waitUntilBlocked(worker, { operation: sweep })).toContain(pauser.pid);
          pauseGate.release();
        }
        await pause;
      } finally {
        pauseGate.release();
        released.release();
        await pauseDrained;
        await drained;
      }
      await assertCancelled(f);
      const [current] = await seed.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, child.id));
      if (stage === "unsent") {
        expect(current).toMatchObject({
          state: "dead",
          lastError: "cancelled: task paused",
          dispatchedAt: null,
          leaseToken: null,
        });
        expect((await dreamAgent(seed.db, f.sourceId)).processUnconfirmedAt).toBeNull();
      } else {
        if (stage === "wire_sent") {
          expect(current?.dispatchedAt).not.toBeNull();
          expect(current?.state).toBe("ambiguous");
        } else {
          // The final socket fence proves no send and rolls back its dispatch marker.
          expect(current?.dispatchedAt).toBeNull();
          expect(current?.state).toBe("pending");
        }
        const stops = await seed.db
          .select()
          .from(taskEffects)
          .where(
            and(
              eq(taskEffects.taskId, f.taskId),
              eq(taskEffects.effectKind, "runtime_stop"),
              eq(taskEffects.agentId, String(f.sourceId)),
            ),
          );
        expect(
          stops.some(
            (stop) =>
              stop.spawnIncarnationId === child.spawnIncarnationId &&
              stop.executionGeneration === child.executionGeneration,
          ),
        ).toBe(true);
        const occupied = await usage(f);
        await exactExit(f, f.sourceId);
        expect(await usage(f)).toBe((occupied ?? 0) - 1);
      }
      expect(sent.filter((c) => c.type === "SpawnAgent" && c.forkFrom)).toEqual([]);
      expect(sent.filter((c) => c.type === "SpawnAgent" && !c.forkFrom)).toHaveLength(
        stage === "wire_sent" ? 1 : 0,
      );
      expect(sent.filter((c) => c.type === "SendInput")).toEqual([]);
    },
  );

  it("pause cancels a leased credential replacement once per logical root", async () => {
    const f = await fixture(1);
    const root = await expireForkCredential(f);
    const reissue = createForkSpawnReissueJob(worker.db);
    const [leased] = await reissue.claim(worker.db, { limit: 1 });
    if (!leased) throw new Error("missing leased credential replacement");
    expect(leased.rootAttemptId).toBe(root.attemptId);
    const replacementFixture = { ...f, attempts: [leased] };
    const pauseGate = gateBeforeCommit(pauser);
    const pause = pauseTaskExecution(pauseGate.db, command(f, "pause-reissue"));
    const pauseDrained = Promise.allSettled([pause]);
    let running: ReturnType<typeof reissue.run> | undefined;
    let drained: Promise<object> | undefined;
    try {
      await pauseGate.entered;
      running = reissue.run(leased);
      drained = Promise.allSettled([running]);
      expect(await env.waitUntilBlocked(worker, { operation: running })).toContain(pauser.pid);
    } finally {
      pauseGate.release();
      await pauseDrained;
      await drained;
    }
    await pause;
    await running;
    for (const old of [root, leased])
      await completeForkContext(worker.db, f.runtimeId, {
        attemptId: old.attemptId,
        agentId: old.agentId,
        error: "obsolete capture failure",
      });
    await assertCancelled(replacementFixture);
    const ledger = await seed.db
      .select()
      .from(taskPauseForkCancellations)
      .where(eq(taskPauseForkCancellations.taskId, f.taskId));
    expect(ledger[0]).toMatchObject({ rootAttemptId: root.attemptId, attemptId: leased.attemptId });
    expect(
      sent.filter((c) => c.type === "SpawnAgent" && c.agentId === String(root.agentId)),
    ).toHaveLength(1);
    expect(await reissue.claim(worker.db, { limit: 1 })).toEqual([]);
  });

  const FORK_CONTENTION = "[fork-spawn] contention_waiting";
  it.each(["before its preparation", "before its first fence", "between its fences"] as const)(
    "queues a fork reissue again when its account is held %s",
    async (stage) => {
      const f = await fixture(1);
      const mint = await installAppCredential(f);
      const warn = vi.spyOn(console, "warn");
      onTestFinished(() => {
        mint.mockRestore();
        warn.mockRestore();
      });
      const root = await expireForkCredential(f);
      const readAttempt = async (attemptId: string) =>
        must(
          (
            await seed.db
              .select()
              .from(forkSpawnAttempts)
              .where(eq(forkSpawnAttempts.attemptId, attemptId))
          )[0],
          "fork attempt",
        );
      let holder: { ready: Promise<void>; end: () => Promise<void> } | undefined;
      const hold = () => {
        holder ??= holdLocks(pauser, async (tx) => {
          await tx.select().from(accounts).where(eq(accounts.id, f.accountId)).for("update");
        });
        return holder.ready;
      };
      const contended = new Proxy(worker.db, {
        get(source, property, receiver) {
          // eslint-disable-next-line @typescript-eslint/no-unsafe-return -- transparent database proxy.
          if (property !== "transaction") return Reflect.get(source, property, receiver);
          return async <T>(
            body: Parameters<PostgresSession["db"]["transaction"]>[0],
          ): Promise<T> => {
            const result = await source.transaction(body);
            const agent = await dreamAgent(seed.db, root.agentId);
            const attempt = await readAttempt(leased.attemptId);
            if (
              (stage === "before its preparation" && attempt.state === "dispatching") ||
              (stage === "between its fences" &&
                agent.processUnconfirmedIncarnationId === leased.incarnation)
            )
              await hold();
            return result as T;
          };
        },
      });
      const reissue = createForkSpawnReissueJob(contended);
      const [claimed] = await reissue.claim(worker.db, { limit: 1 });
      const leased = must(claimed, "leased credential replacement");
      const accept = must(vi.mocked(sendRuntimeCommand).getMockImplementation(), "fork transport");
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if (stage === "before its first fence" && args[1].type === "SpawnAgent") await hold();
        return accept(...args);
      });
      sent.length = 0;
      const limits = await observeShortLockTimeout(worker.db.$client, "0");
      const spawns = () => sent.filter((c) => c.type === "SpawnAgent");
      try {
        const running = executeDueWorkItem(reissue, leased);
        await env.waitUntilBlocked(worker, { operation: running });
        expect(await running).not.toHaveProperty("retryable");
        expect(limits.timeouts().length).toBeGreaterThan(0);
        expect(spawns()).toEqual([]);
        const queued = await readAttempt(leased.attemptId);
        expect(queued).toMatchObject({
          state: "reissue_pending",
          captureId: root.captureId,
          rootAttemptId: root.attemptId,
          captureError: null,
          retryAttempts: 0,
          claimToken: null,
        });
        expect(queued.dueAt).not.toBeNull();
        expect(await dreamAgent(seed.db, root.agentId)).toMatchObject({
          processUnconfirmedAt: null,
          processUnconfirmedIncarnationId: null,
        });
        expect((await dreamAgent(seed.db, root.agentId)).state).not.toBe("errored");
        expect(warn.mock.calls.filter(([message]) => message === FORK_CONTENTION)).toEqual([
          [
            FORK_CONTENTION,
            {
              attemptId: leased.attemptId,
              agentId: root.agentId,
              site: expect.any(String) as string,
              contentionKind: "55P03",
            },
          ],
        ]);
      } finally {
        await holder?.end();
        await limits.restore();
      }
      vi.mocked(sendRuntimeCommand).mockImplementation(accept);
      await seed.db
        .update(forkSpawnAttempts)
        .set({ dueAt: new Date(Date.now() - 1_000) })
        .where(eq(forkSpawnAttempts.attemptId, leased.attemptId));
      const next = createForkSpawnReissueJob(worker.db);
      const [again] = await next.claim(worker.db, { limit: 1 });
      await executeDueWorkItem(next, must(again, "queued credential replacement"));
      expect(spawns()).toHaveLength(1);
      expect(await readAttempt(leased.attemptId)).toMatchObject({ state: "captured" });
    },
  );

  it.each(["pause_first", "capture_first"] as const)(
    "mixed started/waiting batch preserves ordinary owners through %s capture fan-in",
    async (order) => {
      const f = await fixture(2);
      const { job, item } = await ready(f);
      const captureSession = await env.session(`capture receipt ${order}`);
      const onWire = barrier();
      const ackReleased = barrier();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, () => {
          sent.push(args[1]);
        });
        if (args[1].type === "SpawnAgent" && args[1].forkFrom) {
          onWire.release();
          await ackReleased.wait;
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck" as const,
          commandId: "test",
          accepted: true,
        };
      });
      const running = job.run(item);
      const runningDrained = Promise.allSettled([running]);
      const gate = gateBeforeCommit(order === "pause_first" ? pauser : captureSession);
      let pause: ReturnType<typeof pauseTaskExecution> | undefined;
      let capture: ReturnType<typeof completeForkContext> | undefined;
      let drained: Promise<object> | undefined;
      try {
        await reachedBeforeFinish(onWire.wait, running);
        await reportDreamSpawned(seed.db, item.agentId);
        const input = { attemptId: item.attemptId, agentId: item.agentId };
        if (order === "pause_first") {
          pause = pauseTaskExecution(gate.db, command(f, "mixed-pause"));
          drained = Promise.allSettled([pause]);
          await gate.entered;
          capture = completeForkContext(captureSession.db, f.runtimeId, input);
          drained = Promise.allSettled([pause, capture]);
          expect(await env.waitUntilBlocked(captureSession, { operation: capture })).toContain(
            pauser.pid,
          );
        } else {
          capture = completeForkContext(gate.db, f.runtimeId, input);
          drained = Promise.allSettled([capture]);
          await gate.entered;
          pause = pauseTaskExecution(pauser.db, command(f, "mixed-pause"));
          drained = Promise.allSettled([pause, capture]);
          expect(await env.waitUntilBlocked(pauser, { operation: pause })).toContain(
            captureSession.pid,
          );
        }
      } finally {
        gate.release();
        await drained;
        resolveForkContext(item.attemptId, item.agentId);
        ackReleased.release();
        await runningDrained;
      }
      await pause;
      await capture;
      await running;
      const cancelled = f.attempts.filter((a) => a.attemptId !== item.attemptId);
      await assertCancelled(f, cancelled);
      const [captured] = await seed.db
        .select()
        .from(forkSpawnAttempts)
        .where(eq(forkSpawnAttempts.attemptId, item.attemptId));
      expect(captured?.state).toBe("captured");
      const survivor = await dreamAgent(seed.db, item.agentId);
      expect(survivor.stopReason).not.toBe("retired");
      expect(survivor.errorType).toBeNull();
      const ordinaryAssignments = await seed.db
        .select()
        .from(todos)
        .where(and(eq(todos.targetAgentId, item.agentId), eq(todos.kind, "assignment")));
      expect(ordinaryAssignments).toHaveLength(1);
      expect(ordinaryAssignments[0]).toMatchObject({ completed: false, resolution: null });

      const owners = await seed.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.taskId, f.taskId));
      expect(owners.map((o) => o.agentId).sort()).toEqual(
        [f.coordinator.id, f.sourceId, item.agentId].sort(),
      );
      expect(owners.every((o) => o.mode === "continue")).toBe(true);
      const batchId = item.batchId;
      if (!batchId) throw new Error("missing mixed batch");
      const batch = await readForkBatch(seed.db, batchId);
      if (!batch) throw new Error("missing cancelled fan-in");
      await expect(recoverForkBatch(worker.db, batch.effect)).resolves.toMatchObject({
        outcome: "succeeded",
      });
      expect(await seed.db.select().from(todos).where(eq(todos.targetAgentId, f.sourceId))).toEqual(
        [],
      );
      expect(sent.filter((c) => c.type === "SendInput")).toEqual([]);
    },
  );

  it.each(["pause_first", "capture_first"] as const)(
    "captured never-started fork is cancelled through %s capture fan-in",
    async (order) => {
      const f = await fixture(2);
      const { job, item } = await ready(f);
      const captureSession = await env.session(`capture receipt ${order}`);
      const onWire = barrier();
      const ackReleased = barrier();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        await runSendBoundary(args, () => {
          sent.push(args[1]);
        });
        if (args[1].type === "SpawnAgent" && args[1].forkFrom) {
          onWire.release();
          await ackReleased.wait;
        }
        return {
          v: RUNTIME_PROTOCOL_VERSION,
          kind: "commandAck" as const,
          commandId: "test",
          accepted: true,
        };
      });
      const running = job.run(item);
      const runningDrained = Promise.allSettled([running]);
      const gate = gateBeforeCommit(order === "pause_first" ? pauser : captureSession);
      let pause: ReturnType<typeof pauseTaskExecution> | undefined;
      let capture: ReturnType<typeof completeForkContext> | undefined;
      let drained: Promise<object> | undefined;
      try {
        await reachedBeforeFinish(onWire.wait, running);
        expect((await dreamAgent(seed.db, item.agentId)).lastSpawnAt).toBeNull();
        const input = { attemptId: item.attemptId, agentId: item.agentId };
        if (order === "pause_first") {
          pause = pauseTaskExecution(gate.db, command(f, "mixed-pause"));
          drained = Promise.allSettled([pause]);
          await gate.entered;
          capture = completeForkContext(captureSession.db, f.runtimeId, input);
          drained = Promise.allSettled([pause, capture]);
          expect(await env.waitUntilBlocked(captureSession, { operation: capture })).toContain(
            pauser.pid,
          );
        } else {
          capture = completeForkContext(gate.db, f.runtimeId, input);
          drained = Promise.allSettled([capture]);
          await gate.entered;
          pause = pauseTaskExecution(pauser.db, command(f, "mixed-pause"));
          drained = Promise.allSettled([pause, capture]);
          expect(await env.waitUntilBlocked(pauser, { operation: pause })).toContain(
            captureSession.pid,
          );
        }
      } finally {
        gate.release();
        await drained;
        resolveForkContext(item.attemptId, item.agentId);
        ackReleased.release();
        await runningDrained;
      }
      await pause;
      await capture;
      await running;
      await assertCancelled(f);
      const owners = await seed.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.taskId, f.taskId));
      expect(owners.some((owner) => owner.agentId === item.agentId)).toBe(false);
      expect(await usage(f)).toBe(3);
      await reportDreamSpawned(seed.db, item.agentId);
      expect((await dreamAgent(seed.db, item.agentId)).stopReason).toBe("retired");
      expect(
        await seed.db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.agentId, item.agentId)),
      ).toEqual([]);
      await exactExit(f, item.agentId);
      expect(await usage(f)).toBe(2);
      await exactExit(f, f.coordinator.id);
      await exactExit(f, f.sourceId);
      await resumeTaskExecution(pauser.db, command(f, "resume-captured"));
      expect(
        sent.filter((c) => c.type === "SpawnAgent" && Number(c.agentId) === item.agentId),
      ).toHaveLength(1);
      const destination = await dreamAgent(seed.db, item.agentId);
      expect(destination.stopReason).toBe("retired");
      expect(
        await seed.db
          .select()
          .from(taskAgentResumeOwners)
          .where(eq(taskAgentResumeOwners.agentId, item.agentId)),
      ).toEqual([]);
    },
  );

  it.each(["pause_first", "stale_writer_first"] as const)(
    "sticky batch cancellation survives %s stale continuation write",
    async (order) => {
      const f = await fixture();
      const batchId = f.attempts[0]?.batchId;
      if (!batchId) throw new Error("missing batch identity");
      const stale = await readForkBatch(seed.db, batchId);
      if (!stale) throw new Error("missing stale continuation");
      const gate = gateBeforeCommit(order === "pause_first" ? pauser : worker);
      let pause: ReturnType<typeof pauseTaskExecution>;
      let write: Promise<void>;
      if (order === "pause_first") {
        pause = pauseTaskExecution(gate.db, command(f, "sticky-pause"));
        const pauseDrained = Promise.allSettled([pause]);
        try {
          await gate.entered;
          write = writeForkBatch(worker.db, stale.effect.id, stale.batch);
          const writeDrained = Promise.allSettled([write]);
          try {
            expect(await env.waitUntilBlocked(worker, { operation: write })).toContain(pauser.pid);
          } finally {
            gate.release();
            await writeDrained;
          }
        } finally {
          gate.release();
          await pauseDrained;
        }
      } else {
        write = gate.db.transaction(async (tx) => {
          await lockRuntimeCapacity(tx, f.runtimeId);
          await tx.select().from(tasks).where(eq(tasks.id, f.taskId)).for("update");
          await writeForkBatch(tx, stale.effect.id, stale.batch);
        });
        const writeDrained = Promise.allSettled([write]);
        try {
          await gate.entered;
          pause = pauseTaskExecution(pauser.db, command(f, "sticky-pause"));
          const pauseDrained = Promise.allSettled([pause]);
          try {
            expect(await env.waitUntilBlocked(pauser, { operation: pause })).toContain(worker.pid);
          } finally {
            gate.release();
            await pauseDrained;
          }
        } finally {
          gate.release();
          await writeDrained;
        }
      }
      await pause;
      await write;
      await assertCancelled(f);
      await expect(recoverForkBatch(worker.db, stale.effect)).resolves.toMatchObject({
        outcome: "succeeded",
      });
      expect(await dreamWakeBlocksDelivery(seed.db, f.taskId, f.sourceId)).toBe(false);
      expect(sent.filter((c) => c.type === "SpawnAgent" || c.type === "SendInput")).toEqual([]);
    },
  );

  it("cancels only the exact never-started fork assignment and preserves its parent plus ordinary work", async () => {
    const f = await fixture(1);
    const destination = f.attempts[0];
    if (!destination) throw new Error("missing destination");
    const [assignment] = await seed.db
      .select()
      .from(todos)
      .where(eq(todos.targetAgentId, destination.agentId));
    if (!assignment) throw new Error("missing accepted assignment");
    const parentId = ulid();
    const ordinaryId = ulid();
    const unrelatedId = ulid();
    const laterAssignmentId = ulid();
    await seed.db.insert(todos).values([
      {
        id: parentId,
        taskId: f.taskId,
        seq: 100,
        content: "parent blocker remains addressable",
        kind: "blocker",
        targetType: "agent",
        targetAgentId: f.coordinator.id,
        createdByAgentId: f.sourceId,
      },
      {
        id: ordinaryId,
        taskId: f.taskId,
        seq: 101,
        content: "ordinary started source assignment",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: f.sourceId,
        createdByAgentId: f.coordinator.id,
      },
      {
        id: unrelatedId,
        taskId: f.taskId,
        seq: 102,
        content: "unrelated retained question",
        kind: "question",
        targetType: "agent",
        targetAgentId: destination.agentId,
        createdByAgentId: f.coordinator.id,
      },
    ]);
    await seed.db.update(todos).set({ parentTodoId: parentId }).where(eq(todos.id, assignment.id));
    await seed.db.insert(todos).values({
      id: laterAssignmentId,
      taskId: f.taskId,
      seq: 103,
      content: "later unrelated destination assignment",
      kind: "assignment",
      targetType: "agent",
      targetAgentId: destination.agentId,
      createdByAgentId: f.coordinator.id,
    });
    await pauseTaskExecution(pauser.db, command(f, "pause-assignment"));
    const [attempt] = await seed.db
      .select()
      .from(forkSpawnAttempts)
      .where(eq(forkSpawnAttempts.attemptId, destination.attemptId));
    expect(attempt?.state).toBe("cancelled");
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, destination.agentId)),
    ).toEqual([]);
    const [cancelled] = await seed.db.select().from(todos).where(eq(todos.id, assignment.id));
    expect(cancelled).toMatchObject({
      completed: true,
      resolution: "cancelled: task paused",
      parentTodoId: parentId,
      targetAgentId: destination.agentId,
    });
    expect(cancelled?.completedAt).not.toBeNull();
    for (const id of [parentId, ordinaryId, unrelatedId, laterAssignmentId]) {
      const [kept] = await seed.db.select().from(todos).where(eq(todos.id, id));
      expect(kept).toMatchObject({ completed: false, resolution: null });
    }
    const queued = await seed.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.taskId));
    expect(
      queued.filter(
        (row) => row.kind === "todo_cancelled_notice" || row.kind === "fork_failure_notice",
      ),
    ).toEqual([]);
  });

  it.each([false, true])(
    "pause-first cancels waiting_slot including leased job=%s",
    async (leased) => {
      const f = await fixture();
      const admission = leased ? await ready(f) : undefined;
      const gate = gateBeforeCommit(pauser);
      const pause = pauseTaskExecution(gate.db, command(f, "pause"));
      const settling = Promise.allSettled([pause]);
      let running: ReturnType<ReturnType<typeof createForkSlotAdmissionJob>["run"]> | undefined;
      let drained: Promise<object> | undefined;
      try {
        await gate.entered;
        if (admission) {
          running = admission.job.run(admission.item);
          drained = Promise.allSettled([running]);
          expect(await env.waitUntilBlocked(worker, { operation: running })).toContain(pauser.pid);
        }
      } finally {
        gate.release();
        await settling;
        await drained;
      }
      await pause;
      await running;
      await assertCancelled(f);
      expect(sent.filter((c) => c.type === "SpawnAgent")).toEqual([]);
      expect(await usage(f)).toBe(2);
      for (const attempt of f.attempts) {
        await completeForkContext(worker.db, f.runtimeId, {
          attemptId: attempt.attemptId,
          agentId: attempt.agentId,
        });
        await completeForkContext(worker.db, f.runtimeId, {
          attemptId: attempt.attemptId,
          agentId: attempt.agentId,
          error: "obsolete failure",
        });
      }
      await assertCancelled(f);
    },
  );

  it("refused resume emits no cancellation notice; admitted, duplicate and repaired resume emit one aggregate", async () => {
    const f = await fixture();
    await pauseTaskExecution(pauser.db, command(f, "pause"));
    await assertCancelled(f);
    await seed.db.update(runtimes).set({ maxAgents: 1 }).where(eq(runtimes.id, f.runtimeId));
    await expect(resumeTaskExecution(pauser.db, command(f, "refused"))).rejects.toBeInstanceOf(
      TaskResumeCapacityError,
    );
    const notices = () =>
      seed.db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.taskId, f.taskId),
            eq(pendingAgentInputs.kind, "fork_failure_notice"),
          ),
        );
    expect(await notices()).toEqual([]);
    await exactExit(f, f.coordinator.id);
    await exactExit(f, f.sourceId);
    await seed.db.update(runtimes).set({ maxAgents: 2 }).where(eq(runtimes.id, f.runtimeId));
    const resume = command(f, "resume");
    await resumeTaskExecution(pauser.db, resume);
    await resumeTaskExecution(worker.db, resume);
    await resumeTaskExecution(worker.db, command(f, "duplicate"));
    await runEffectSweep(seed.db, { kinds: ["db_repair"] });
    const rows = await notices();
    expect(rows).toHaveLength(1);
    for (const attempt of f.attempts)
      expect(rows[0]?.payload).toContain((await dreamAgent(seed.db, attempt.agentId)).wireName);
    const owners = await seed.db
      .select()
      .from(taskAgentResumeOwners)
      .where(eq(taskAgentResumeOwners.taskId, f.taskId));
    expect(owners.map((o) => o.agentId).sort()).toEqual([f.coordinator.id, f.sourceId].sort());
    expect(owners.every((o) => o.mode === "continue")).toBe(true);
    expect(await createForkSlotAdmissionJob(worker.db).claim(worker.db, { limit: 10 })).toEqual([]);
    expect(sent.filter((c) => c.type === "SpawnAgent" && c.forkFrom)).toEqual([]);
    expect(
      sent.filter((c) => c.type === "SendInput" && c.text.includes("cancelled source assignment")),
    ).toEqual([]);
  });
});
