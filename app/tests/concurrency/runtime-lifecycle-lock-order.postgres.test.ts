import * as rowLocks from "@/server/db/row-lock-busy";
import { must, waitFor } from "../helpers/assert";
import { confirmValidatorRecycleStop } from "@/server/task-state/effects/validator-recycle-confirmation";
import { maybeRecycleValidator } from "@/server/engine/validator-session-lifecycle";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  agentDataRemovals,
  agents,
  projects,
  roles,
  todos,
  taskEffects,
  events,
  resultAttempts,
  resultItems,
  runtimeSignalReceipts,
  runtimes,
  tasks,
  pendingAgentInputs,
  taskAgentResumeOwners,
  taskStates,
} from "@/server/db/schema";
import {
  pauseTaskExecution,
  resumeTaskExecution,
  reconcileAdmittedTaskResumeOwner,
} from "@/server/engine/task-pause";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { verifyAgentLifecycleProjection } from "../helpers/lifecycle-projection";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { claimEffects } from "@/server/task-state/effects/claim";
import { markDispatched, markAmbiguous } from "@/server/task-state/effects/lease";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { runtimeSlotUsageSql } from "@/server/task-state/runtime-capacity";
import { newWireCommandId } from "@/server/runtime/command-id";
import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { sendRuntimeCommand, CommandAckRejectedError } from "@/server/runtime/commands";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { appendRuntimeAgentLifecycle } from "@/server/runtime/signals/lifecycle";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { setTestDb, type AppDb } from "@/server/db/client";
import type { RuntimeSignal } from "@/server/runtime/protocol";
import { scaffoldTask } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  barrier,
  gateBeforeCommit,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  rolledBackSkip,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { activeAgentsSignal, testSignalContext } from "../helpers/runtime-signal";
import { maybeQueueIncompleteTodosNudge } from "@/server/engine/incomplete-todos-nudge";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { deadlockCount } from "../helpers/postgres-lock-probes";

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock, acceptRuntimeCommand: accept } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(accept) };
});

describePostgres("runtime lifecycle lock order", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "runtime_lifecycle_locks",
      schema: { kind: "app" },
    });
    seeder = await env.session("runtime-lifecycle-seeder");
  }, 180_000);

  afterEach(() => {
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    resetRuntimeConnectionsForTests();
  });

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function repositoryFixture() {
    const fixture = await scaffoldTask(seeder.db, {
      withWorker: true,
      taskStatus: "running",
      coordinatorState: "unknown",
    });
    if (!fixture.worker) throw new Error("missing worker");
    expect(fixture.coordinator.id).toBeLessThan(fixture.worker.id);
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: fixture.accountId,
    });
    const connectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    const spawnIncarnationId = crypto.randomUUID();
    await seeder.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: connectionId,
        activeConnectionSeq: 1,
      })
      .where(eq(runtimes.id, runtimeId));
    await setRuntimeStateStream(seeder.db, runtimeId, { epoch: streamEpoch, sequence: 0 });
    await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.taskId));
    await seeder.db
      .update(agents)
      .set({
        state: "idle",
        runtimeId,
        turnIncarnationId: spawnIncarnationId,
        executionGeneration: 0,
      })
      .where(eq(agents.id, fixture.worker.id));
    await seeder.db
      .update(agents)
      .set({ state: "unknown", pid: null, runtimeId: null })
      .where(eq(agents.id, fixture.coordinator.id));
    await seedAgentLifecycleProjection(seeder.db, fixture.coordinator.id);
    await seedAgentLifecycleProjection(seeder.db, fixture.worker.id);
    return {
      fixture,
      runtimeId,
      connectionId,
      streamEpoch,
      spawnIncarnationId,
      authority: sessionAuthority(runtimeId, connectionId, 1),
    };
  }

  it.each([false, true])(
    "reconciles an agent reported by its previous runtime (moves back=%s)",
    async (movesBack) => {
      const f = await repositoryFixture();
      setTestDb(seeder.db);
      const worker = must(f.fixture.worker, "worker");
      const previous = await createTestRuntime(seeder.db, { accountId: f.fixture.accountId });
      const holder = await env.session("agent runtime move");
      const incoming = await env.session("snapshot from previous runtime");
      await seeder.db
        .update(agents)
        .set({ runtimeId: previous.runtimeId })
        .where(eq(agents.id, worker.id));
      const ownerLocked = barrier();
      const settleMove = barrier();
      const move = movesBack
        ? holder.db.transaction(async (tx) => {
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, f.fixture.taskId))
              .for(TASK_ROW_LOCK);
            await tx.update(agents).set({ runtimeId: f.runtimeId }).where(eq(agents.id, worker.id));
            ownerLocked.release();
            await settleMove.wait;
          })
        : undefined;
      if (move) await ownerLocked.wait;
      const missingAgentId = 2_147_483_600;
      const report = reconcileActiveAgents(incoming.db, {
        runtimeId: f.runtimeId,
        authority: f.authority,
        signal: activeAgentsSignal(
          [
            {
              agentId: String(worker.id),
              state: "idle",
              pid: 127,
              worktreePath: "/reported-checkout",
              executionGeneration: 0,
              spawnIncarnationId: f.spawnIncarnationId,
            },
            {
              agentId: String(missingAgentId),
              state: "idle",
              pid: 128,
              worktreePath: "/missing-agent",
              executionGeneration: 0,
              spawnIncarnationId: crypto.randomUUID(),
            },
          ],
          f.connectionId,
          { streamEpoch: f.streamEpoch, stateSequenceHighWater: 1 },
        ),
      });
      try {
        if (move)
          expect(await env.waitUntilBlocked(incoming, { operation: report })).toContain(holder.pid);
      } finally {
        settleMove.release();
        await move;
      }
      expect(await report).toMatchObject({ accepted: true });
      const [current] = await seeder.db.select().from(agents).where(eq(agents.id, worker.id));
      expect(current).toMatchObject(
        movesBack
          ? { runtimeId: f.runtimeId, worktreePath: "/reported-checkout", pid: 127 }
          : { runtimeId: previous.runtimeId, worktreePath: "/w2", pid: null },
      );
      expect(
        await seeder.db
          .select({
            agentId: agentDataRemovals.agentId,
            scope: agentDataRemovals.scope,
          })
          .from(agentDataRemovals)
          .where(eq(agentDataRemovals.runtimeId, f.runtimeId))
          .orderBy(agentDataRemovals.agentId),
      ).toEqual([
        ...(movesBack ? [] : [{ agentId: worker.id, scope: "checkout" }]),
        { agentId: missingAgentId, scope: "agent" },
      ]);
      const workerCommands = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.map(([, body]) => body)
        .filter((body) => "agentId" in body && body.agentId === String(worker.id));
      expect(workerCommands).toEqual(
        movesBack
          ? []
          : [
              expect.objectContaining({
                type: "StopAgent",
                expectedExecutionGeneration: 0,
                expectedSpawnIncarnationId: f.spawnIncarnationId,
              }),
            ],
      );
    },
  );

  async function assertRepositorySignalLocksCoordinatorFirst(
    signalFor: (
      fixture: Awaited<ReturnType<typeof repositoryFixture>>,
    ) => Extract<RuntimeSignal, { type: "CommitDetected" | "WorktreeChanged" }>,
    options: Readonly<{
      submittedResult?: { branch: string; fenced: boolean; invalidated: boolean };
    }> = {},
  ) {
    const fixture = await repositoryFixture();
    if (!fixture.fixture.worker) throw new Error("missing worker");
    const signal = signalFor(fixture);
    const frozen = options.submittedResult;
    const submitted = frozen
      ? await seedSubmittedResult(seeder.db, fixture.fixture.taskId, "Repository lock-order Result")
      : null;
    if (submitted && frozen) {
      await seeder.db.insert(resultItems).values({
        id: ulid(),
        projectId: fixture.fixture.projectId,
        attemptId: submitted.attemptId,
        position: 0,
        registeredType: "repository_snapshot",
        role: "primary",
        title: "Repository snapshot",
        displayMetadata: {
          branch: frozen.branch,
          headSha: "1".repeat(40),
          // An unfenced attempt is one frozen before the fence existed. It is
          // exactly the row that has never been invalidatable, so it stays put.
          runtimeStreamBarrier: frozen.fenced
            ? {
                source: "runtime",
                runtimeId: fixture.runtimeId,
                streamEpoch: fixture.streamEpoch,
                stateSequenceHighWater: 0,
              }
            : null,
        },
        snapshotSourceTaskId: fixture.fixture.taskId,
        snapshotBranch: frozen.branch,
        snapshotHeadSha: "1".repeat(40),
      });
    }
    const signalSession = await env.session("repository-signal");
    const workerHolder = await env.session("repository-worker-holder");
    const coordinatorProbe = await env.session("repository-coordinator-probe");
    const signalId = crypto.randomUUID();
    setTestDb(signalSession.db);
    await workerHolder.query("BEGIN");
    await workerHolder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [
      fixture.fixture.worker.id,
    ]);

    const handled = handleRuntimeSignal(
      signal,
      testSignalContext({
        runtimeId: fixture.runtimeId,
        connectionId: fixture.connectionId,
        signalId,
        sessionAuthority: fixture.authority,
      }),
    );
    expect(await env.waitUntilBlocked(signalSession)).toContain(workerHolder.pid);

    await coordinatorProbe.query("BEGIN");
    const probe = coordinatorProbe.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [
      fixture.fixture.coordinator.id,
    ]);
    expect(await env.waitUntilBlocked(coordinatorProbe)).toContain(signalSession.pid);
    expect(await settleState(probe)).toBe("pending");

    await workerHolder.query("COMMIT");
    await handled;
    await probe;
    await coordinatorProbe.query("ROLLBACK");
    const facts = await seeder.db
      .select({ id: events.id, payload: events.payload })
      .from(events)
      .where(
        and(
          eq(events.taskId, fixture.fixture.taskId),
          eq(events.eventType, signal.type),
          eq(events.agentId, fixture.fixture.worker.id),
          eq(events.lifecycleSubjectKind, "agent"),
        ),
      );
    expect(facts).toHaveLength(1);
    expect(facts[0]?.payload).toMatchObject({
      executionGeneration: 0,
      spawnIncarnationId: "spawnIncarnationId" in signal ? signal.spawnIncarnationId : null,
    });
    if (submitted) {
      const [receipt] = await seeder.db
        .select({ result: runtimeSignalReceipts.result })
        .from(runtimeSignalReceipts)
        .where(
          and(
            eq(runtimeSignalReceipts.runtimeId, fixture.runtimeId),
            eq(runtimeSignalReceipts.signalId, signalId),
          ),
        );
      const [attempt] = await seeder.db
        .select({ state: resultAttempts.state })
        .from(resultAttempts)
        .where(eq(resultAttempts.id, submitted.attemptId));
      const invalidationFacts = await seeder.db
        .select({ id: events.id })
        .from(events)
        .where(
          and(eq(events.taskId, fixture.fixture.taskId), eq(events.eventType, "ResultInvalidated")),
        );
      expect(receipt?.result).toBe("completed");
      expect(attempt?.state).toBe(frozen?.invalidated ? "invalidated" : "submitted");
      expect(invalidationFacts).toHaveLength(frozen?.invalidated ? 1 : 0);
    }
  }

  it("waits on the task projection before locking the agent", async () => {
    const fixture = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "unknown",
    });
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: fixture.accountId,
    });
    const spawnIncarnationId = crypto.randomUUID();
    await seeder.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: spawnIncarnationId })
      .where(eq(agents.id, fixture.coordinator.id));
    await seedAgentLifecycleProjection(seeder.db, fixture.coordinator.id);

    const projectionHolder = await env.session("runtime-lifecycle-projection-holder");
    const lifecycleWriter = await env.session("runtime-lifecycle-writer");
    const agentProbe = await env.session("runtime-lifecycle-agent-probe");
    await projectionHolder.query("BEGIN");
    await projectionHolder.query("SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE", [
      fixture.taskId,
    ]);

    const append = lifecycleWriter.db.transaction((tx) =>
      appendRuntimeAgentLifecycle(tx, {
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        signalId: crypto.randomUUID(),
        payload: {
          type: "AgentLifecycleStateChanged",
          agentId: fixture.coordinator.id,
          runtimeId,
          executionGeneration: 0,
          spawnIncarnationId,
          turnEpoch: 0,
          state: "dreaming",
        },
      }),
    );
    expect(await env.waitUntilBlocked(lifecycleWriter)).toContain(projectionHolder.pid);

    await agentProbe.query("BEGIN");
    const locked = await agentProbe.query<{ id: number }>(
      "SELECT id FROM agents WHERE id = $1 FOR UPDATE",
      [fixture.coordinator.id],
    );
    expect(locked).toEqual([{ id: fixture.coordinator.id }]);
    await agentProbe.query("ROLLBACK");

    await projectionHolder.query("COMMIT");
    await expect(append).resolves.toMatchObject({ status: "inserted", applied: true });
  });

  it("locks a disconnected lower-id coordinator before a worker CommitDetected owner", async () => {
    await assertRepositorySignalLocksCoordinatorFirst(
      (fixture) => ({
        type: "CommitDetected",
        agentId: String(fixture.fixture.worker?.id),
        executionGeneration: 0,
        spawnIncarnationId: fixture.spawnIncarnationId,
        sha: "7".repeat(40),
        branch: "unc/repository-lock-order/worker",
        message: "worker commit",
        changedFiles: [],
        streamEpoch: fixture.streamEpoch,
        stateSequence: 1,
        observedAt: new Date().toISOString(),
      }),
      {
        submittedResult: {
          branch: "unc/repository-lock-order/worker",
          fenced: true,
          invalidated: true,
        },
      },
    );
  });

  it("locks a disconnected lower-id coordinator before a worker WorktreeChanged owner", async () => {
    await assertRepositorySignalLocksCoordinatorFirst((fixture) => ({
      type: "WorktreeChanged",
      agentId: String(fixture.fixture.worker?.id),
      executionGeneration: 0,
      spawnIncarnationId: fixture.spawnIncarnationId,
      dirty: true,
      changedFiles: [{ path: "src/worker.ts", kind: "modified", additions: 1, deletions: 0 }],
      uncommittedOnly: true,
      streamEpoch: fixture.streamEpoch,
      stateSequence: 1,
      observedAt: new Date().toISOString(),
    }));
  });

  it("reuses the admitted owner locks for a legacy CommitDetected receipt", async () => {
    await assertRepositorySignalLocksCoordinatorFirst(
      (fixture) => ({
        type: "CommitDetected",
        agentId: String(fixture.fixture.worker?.id),
        sha: "8".repeat(40),
        branch: "unc/repository-lock-order/legacy-worker",
        message: "legacy worker commit",
        changedFiles: [],
      }),
      // No stream epoch on the signal, so nothing orders it against the fence.
      // An observation that cannot be placed either side of the submission is
      // not evidence that the ref moved after it.
      {
        submittedResult: {
          branch: "unc/repository-lock-order/legacy-worker",
          fenced: true,
          invalidated: false,
        },
      },
    );
  });

  it("reuses the admitted owner locks for a legacy WorktreeChanged receipt", async () => {
    await assertRepositorySignalLocksCoordinatorFirst(
      (fixture) => ({
        type: "WorktreeChanged",
        agentId: String(fixture.fixture.worker?.id),
        dirty: true,
        changedFiles: [
          { path: "src/legacy-worker.ts", kind: "modified", additions: 1, deletions: 0 },
        ],
        uncommittedOnly: true,
      }),
      // A runtime too old to report the assigned ref says nothing about where
      // it points, and a dirty tree is not a reason to kill a Result. The
      // attempt is unfenced here, which cannot save it either: the rule never
      // gets as far as the fence.
      {
        submittedResult: {
          branch: "unc/repository-lock-order/legacy-worker",
          fenced: false,
          invalidated: false,
        },
      },
    );
  });
  it("locks the recycle agent before its effect and checks lease time after a contended effect lock", async () => {
    const f = await repositoryFixture();
    const worker = f.fixture.worker;
    if (!worker) throw new Error("missing worker");
    await seeder.db
      .update(roles)
      .set({ isValidator: true })
      .where(eq(roles.id, f.fixture.workerRoleId));
    await seeder.db
      .update(projects)
      .set({ validatorMaxTodos: 0 })
      .where(eq(projects.id, f.fixture.projectId));
    await seeder.db.update(agents).set({ pid: 1234 }).where(eq(agents.id, worker.id));
    await seeder.db.insert(todos).values({
      id: ulid(),
      taskId: f.fixture.taskId,
      seq: 1,
      kind: "assignment",
      content: "completed",
      targetType: "agent",
      targetAgentId: worker.id,
      completed: true,
      completedAt: new Date(),
    });
    await maybeRecycleValidator(seeder.db, String(worker.id));
    const [effect] = await seeder.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.taskId, f.fixture.taskId));
    if (!effect) throw new Error("missing recycle stop");
    const leaseToken = ulid();
    await seeder.query(
      "UPDATE task_effects SET state='leased', lease_token=$1, lease_expires_at=clock_timestamp()+interval '1 hour' WHERE id=$2",
      [leaseToken, effect.id],
    );
    const holder = await env.session("recycle-effect-holder");
    const actor = await env.session("recycle-confirmation");
    const agentProbe = await env.session("recycle-agent-probe");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM task_effects WHERE id=$1 FOR UPDATE", [effect.id]);
    const confirmation = actor.db.transaction((tx) =>
      confirmValidatorRecycleStop(tx, effect, { leaseToken }),
    );
    const observed = Promise.allSettled([confirmation]);
    try {
      expect(await env.waitUntilBlocked(actor, { operation: confirmation })).toContain(holder.pid);
      await agentProbe.query("BEGIN");
      await expect(
        agentProbe.query("SELECT id FROM agents WHERE id=$1 FOR UPDATE NOWAIT", [worker.id]),
      ).rejects.toThrow();
      await agentProbe.query("ROLLBACK");
      await holder.query(
        "UPDATE task_effects SET lease_expires_at=clock_timestamp()-interval '1 millisecond' WHERE id=$1",
        [effect.id],
      );
    } finally {
      await holder.query("COMMIT");
      await observed;
    }
    expect(await confirmation).toBe("not_applicable");
    const [owner] = await seeder.db.select().from(agents).where(eq(agents.id, worker.id));
    expect(owner?.executionGeneration).toBe(0);
    expect(owner?.validatorRecycleStopConfirmedAt).toBeNull();
  });
  async function pauseSignalFixture(ambiguousStart = false) {
    const f = await scaffoldTask(seeder.db, {
      freezeGitExecution: true,
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "unknown",
    });
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: f.accountId,
    });
    const authority = registerStubRuntimeSocket(runtimeId);
    await connectTestRuntime(seeder.db, runtimeId, { session: authority });
    const streamEpoch = crypto.randomUUID();
    await setRuntimeStateStream(seeder.db, runtimeId, { epoch: streamEpoch, sequence: 0 });
    await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
    const [a] = await seeder.db.select().from(agents).where(eq(agents.id, f.coordinator.id));
    if (!a) throw new Error("agent missing");
    const incarnation = crypto.randomUUID();
    const generation = a.executionGeneration;
    const request = await seeder.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: f.taskId,
        agentId: a.id,
        previousLifecycleEventId: a.lastLifecycleEventId,
        dedupeKey: `pause-request:${incarnation}`,
        source: "system",
        payload: {
          type: "AgentLifecycleSpawnRequested",
          agentId: a.id,
          runtimeId,
          executionGeneration: generation,
          spawnIncarnationId: incarnation,
        },
      }),
    );
    if (ambiguousStart) {
      const [spawn] = await seeder.db.transaction((tx) =>
        armLifecycleEffects(
          tx,
          { taskId: f.taskId, lifecycleEventId: request.event.id, originCycle: 1 },
          preallocateEffectIntents([
            {
              kind: "runtime_spawn",
              target: String(a.id),
              payload: { requestId: newWireCommandId(), firstStart: true, restartBudget: "none" },
              runtimeOwner: {
                runtimeId,
                agentId: String(a.id),
                executionGeneration: generation,
                spawnIncarnationId: incarnation,
              },
            },
          ]),
        ),
      );
      if (!spawn) throw new Error("spawn missing");
      const [leased] = await claimEffects(seeder.db, {
        effectIds: [spawn.id],
        limit: 1,
        localSessions: [authority],
      });
      if (!leased?.leaseToken) throw new Error("spawn lease missing");
      await seeder.db.transaction(async (tx) => {
        await markDispatched(
          tx,
          { id: leased.id, leaseToken: leased.leaseToken },
          { runtimeId, connectionSeq: authority.activeConnectionSeq },
        );
        await markAmbiguous(
          tx,
          { id: leased.id, leaseToken: leased.leaseToken },
          {
            kind: "spawn_ack_without_evidence",
            summary: "accepted start awaiting process evidence",
          },
        );
      });
    } else
      await seeder.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.taskId,
          agentId: a.id,
          previousLifecycleEventId: request.event.id,
          dedupeKey: `pause-spawn:${incarnation}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId: a.id,
            runtimeId,
            executionGeneration: generation,
            spawnIncarnationId: incarnation,
            pid: 4242,
            turnEpoch: 0,
          },
        }),
      );
    const writer = await env.session("pause signal writer");
    const pauser = await env.session("signal concurrent pause");
    const background: (() => Promise<void>)[] = [];
    const context = () =>
      testSignalContext({
        runtimeId,
        connectionId: authority.connectionId,
        sessionAuthority: authority,
        signalId: crypto.randomUUID(),
        scheduleBackground: (work) => {
          background.push(work);
        },
      });
    const drain = async () => {
      for (const work of background.splice(0)) await work();
    };
    const signal = async (value: RuntimeSignal) => {
      setTestDb(writer.db);
      await handleRuntimeSignal(value, context());
      await drain();
    };
    const identity = {
      agentId: String(a.id),
      executionGeneration: generation,
      spawnIncarnationId: incarnation,
      streamEpoch,
    };
    return {
      f,
      runtimeId,
      authority,
      streamEpoch,
      incarnation,
      generation,
      writer,
      pauser,
      signal,
      identity,
    };
  }
  async function pauseSignalOwner(taskId: string) {
    return (
      await seeder.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.taskId, taskId))
    )[0];
  }
  async function pauseUsage(runtimeId: string) {
    return (
      await seeder.db.execute<{ used: number }>(
        sql`SELECT ${runtimeSlotUsageSql(runtimeId)} AS used`,
      )
    ).rows[0]?.used;
  }
  const executionCommands = () =>
    vi
      .mocked(sendRuntimeCommand)
      .mock.calls.map(([, command]) => command)
      .filter((c) => c.type === "SpawnAgent" || c.type === "SendInput");

  it("late AgentSpawned waits for pause commit and retains the exact stop without input", async () => {
    const f = await pauseSignalFixture(true);
    const inputId = ulid();
    await seeder.db.insert(pendingAgentInputs).values({
      id: inputId,
      taskId: f.f.taskId,
      targetAgentId: f.f.coordinator.id,
      kind: "review_notice",
      payload: "do not send",
    });
    const gate = gateBeforeCommit(f.pauser);
    const pause = pauseTaskExecution(gate.db, {
      taskId: f.f.taskId,
      userId: f.f.userId,
      commandId: ulid(),
    });
    const settledPause = Promise.allSettled([pause]);
    await gate.entered;
    const spawned = f.signal({
      type: "AgentSpawned",
      ...f.identity,
      stateSequence: 1,
      pid: 999,
      turnEpoch: 0,
    });
    const settledSpawn = Promise.allSettled([spawned]);
    try {
      await env.waitUntilBlocked(f.writer, { operation: spawned });
    } finally {
      gate.release();
      await Promise.all([settledPause, settledSpawn]);
    }
    expect((await settledPause)[0].status).toBe("fulfilled");
    expect((await settledSpawn)[0].status).toBe("fulfilled");
    const owner = await pauseSignalOwner(f.f.taskId);
    expect(owner?.stopProvenAt).toBeNull();
    const stops = await seeder.db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, f.f.taskId), eq(taskEffects.effectKind, "runtime_stop")));
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({
      executionGeneration: f.generation,
      spawnIncarnationId: f.incarnation,
    });
    const commands = vi.mocked(sendRuntimeCommand).mock.calls.map(([, c]) => c);
    expect(commands.some((c) => c.type === "SendInput")).toBe(false);
    expect(commands.filter((c) => c.type === "StopAgent").length).toBeGreaterThan(0);
    expect(
      commands
        .filter((c) => c.type === "StopAgent")
        .every(
          (c) =>
            c.expectedExecutionGeneration === f.generation &&
            c.expectedSpawnIncarnationId === f.incarnation,
        ),
    ).toBe(true);
    expect(
      (
        await seeder.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId))
      )[0],
    ).toMatchObject({ payload: "do not send", dispatchClaimedAt: null });
    expect(await pauseUsage(f.runtimeId)).toBe(1);
  });

  it("sent start ambiguity occupies capacity through pause and Idle until exact exit", async () => {
    const f = await pauseSignalFixture(true);
    await pauseTaskExecution(f.pauser.db, {
      taskId: f.f.taskId,
      userId: f.f.userId,
      commandId: ulid(),
    });
    expect(await pauseUsage(f.runtimeId)).toBe(1);
    await f.signal({
      type: "AgentStateChanged",
      ...f.identity,
      stateSequence: 1,
      turnEpoch: 0,
      state: { newState: "idle" },
    });
    expect((await pauseSignalOwner(f.f.taskId))?.stopProvenAt).toBeNull();
    expect(await pauseUsage(f.runtimeId)).toBe(1);
    await f.signal({
      type: "AgentExited",
      ...f.identity,
      stateSequence: 2,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });
    expect((await pauseSignalOwner(f.f.taskId))?.stopProvenAt).toBeInstanceOf(Date);
    expect(await pauseUsage(f.runtimeId)).toBe(0);
    expect(
      (await seeder.db.select().from(taskStates).where(eq(taskStates.taskId, f.f.taskId)))[0]
        ?.pausedAt,
    ).not.toBeNull();
    expect(executionCommands()).toHaveLength(0);
  });

  for (const first of ["pause", "snapshot"] as const)
    it(`${first} wins reconnect snapshot without auto-resuming paused execution`, async () => {
      const f = await pauseSignalFixture();
      const gate = gateBeforeCommit(f.pauser);
      const snapshot = () =>
        activeAgentsSignal(
          [
            {
              agentId: String(f.f.coordinator.id),
              state: "working",
              pid: 4242,
              executionGeneration: f.generation,
              spawnIncarnationId: f.incarnation,
              turnEpoch: 0,
            },
          ],
          f.authority.connectionId,
          { streamEpoch: f.streamEpoch, stateSequenceHighWater: 0 },
        );
      const reconcile = (db: AppDb) =>
        reconcileActiveAgents(db, {
          runtimeId: f.runtimeId,
          authority: f.authority,
          signal: snapshot(),
        });
      const firstOp =
        first === "pause"
          ? pauseTaskExecution(gate.db, {
              taskId: f.f.taskId,
              userId: f.f.userId,
              commandId: ulid(),
            })
          : reconcile(gate.db);
      const firstSettled = Promise.allSettled([firstOp]);
      await gate.entered;
      const trace = instrumentPostgresPool(f.writer.db.$client);
      const lock = vi.spyOn(rowLocks, "acquireRowLocks");
      trace.start();
      try {
        const secondOp =
          first === "pause"
            ? reconcile(f.writer.db)
            : pauseTaskExecution(f.writer.db, {
                taskId: f.f.taskId,
                userId: f.f.userId,
                commandId: ulid(),
              });
        const secondSettled = Promise.allSettled([secondOp]);
        const isCapacityLock = (query: string) =>
          /from "runtimes".*for no key update skip locked/i.test(query);
        const isSnapshotInstall = (query: string) =>
          query.startsWith('insert into "runtime_state_stream_cursors"');
        let skippedTransaction: number | null | undefined;
        try {
          if (first === "pause") {
            // Pause owns the runtime prefix; snapshot admission must abandon
            // this attempt before reaching task or agent ownership.
            const probe = await waitFor(() => rolledBackSkip(trace.queries, isCapacityLock));
            skippedTransaction = probe.transaction;
            expect(
              lock.mock.settledResults.find((result) => result.type === "rejected")?.value,
            ).toMatchObject({ name: "RowLockBusyError", code: "55P03", site: "runtime capacity" });
            expect(await settleState(secondSettled)).toBe("pending");
            expect(
              trace.queries.filter(
                (query) =>
                  query.transaction === skippedTransaction &&
                  (isSnapshotInstall(query.sql) ||
                    /(?:from|update) "(?:tasks|task_states|agents)"(?:\s|$)/i.test(query.sql)),
              ),
            ).toEqual([]);
          } else {
            expect(await env.waitUntilBlocked(f.writer, { operation: secondOp })).toContain(
              f.pauser.pid,
            );
          }
        } finally {
          gate.release();
          await Promise.all([firstSettled, secondSettled]);
        }
        expect((await firstSettled)[0].status).toBe("fulfilled");
        expect((await secondSettled)[0].status).toBe("fulfilled");
        if (first === "pause") {
          expect(
            trace.queries.some(
              (query) =>
                query.rowCount === 1 &&
                query.transaction !== skippedTransaction &&
                isCapacityLock(query.sql) &&
                trace.queries.some(
                  (install) =>
                    install.transaction === query.transaction &&
                    install.rowCount === 1 &&
                    install.issuedAt > query.issuedAt &&
                    isSnapshotInstall(install.sql),
                ) &&
                trace.queries.some(
                  (end) =>
                    end.transaction === query.transaction &&
                    end.kind === "commit" &&
                    end.completedAt !== undefined,
                ),
            ),
          ).toBe(true);
        }
        expect(trace.queries.filter((query) => query.errorCode !== undefined)).toEqual([]);
      } finally {
        lock.mockRestore();
        trace.restore();
      }
      expect(
        (await seeder.db.select().from(taskStates).where(eq(taskStates.taskId, f.f.taskId)))[0]
          ?.pausedAt,
      ).not.toBeNull();
      expect((await pauseSignalOwner(f.f.taskId))?.state).toBe("remembered");
      expect(executionCommands()).toHaveLength(0);
    });

  it("historical exit, notfound and snapshot cannot mutate or release a resumed successor", async () => {
    const f = await pauseSignalFixture();
    await pauseTaskExecution(f.pauser.db, {
      taskId: f.f.taskId,
      userId: f.f.userId,
      commandId: ulid(),
    });
    const owner = await pauseSignalOwner(f.f.taskId);
    if (!owner) throw new Error("pause owner absent");
    await f.signal({
      type: "AgentExited",
      ...f.identity,
      stateSequence: 1,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });
    await resumeTaskExecution(f.pauser.db, {
      taskId: f.f.taskId,
      userId: f.f.userId,
      commandId: ulid(),
    });
    await reconcileAdmittedTaskResumeOwner(f.pauser.db, owner.id);
    const launching = await pauseSignalOwner(f.f.taskId);
    if (!launching?.successorSpawnIncarnationId) throw new Error("successor absent");
    const [before] = await seeder.db.select().from(agents).where(eq(agents.id, f.f.coordinator.id));
    if (!before) throw new Error("agent absent");
    await f.signal({
      type: "AgentExited",
      ...f.identity,
      stateSequence: 2,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });
    await reconcileActiveAgents(f.writer.db, {
      runtimeId: f.runtimeId,
      authority: f.authority,
      signal: activeAgentsSignal(
        [
          {
            agentId: String(before.id),
            state: "working",
            pid: 99,
            executionGeneration: f.generation,
            spawnIncarnationId: f.incarnation,
          },
        ],
        f.authority.connectionId,
        { streamEpoch: f.streamEpoch, stateSequenceHighWater: 2 },
      ),
    });
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "StopAgent") {
        await runSendBoundary(args);
        throw new CommandAckRejectedError(args[4] ?? "stop", `unknown agent: ${String(before.id)}`);
      }
      return acceptRuntimeCommand(...args);
    });
    await f.signal({
      type: "AgentSpawned",
      ...f.identity,
      stateSequence: 3,
      pid: 99,
      turnEpoch: 0,
    });
    const stops = await seeder.db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, f.f.taskId), eq(taskEffects.effectKind, "runtime_stop")));
    await runEffectSweep(f.pauser.db, { effectIds: stops.map((e) => e.id), limit: stops.length });
    const [after] = await seeder.db.select().from(agents).where(eq(agents.id, before.id));
    expect(after).toMatchObject({
      executionGeneration: before.executionGeneration,
      turnIncarnationId: before.turnIncarnationId,
      pid: before.pid,
      state: before.state,
      sessionId: before.sessionId,
      stopReason: before.stopReason,
      intentionalStopAt: before.intentionalStopAt,
    });
    // Obsolete process facts remain journaled; replay must preserve the successor projection.
    await seeder.db.transaction((tx) => verifyAgentLifecycleProjection(tx, f.f.taskId, before.id));
    expect(await pauseUsage(f.runtimeId)).toBe(1);
    expect(await pauseSignalOwner(f.f.taskId)).toMatchObject({
      id: owner.id,
      state: "launching",
      successorExecutionGeneration: launching.successorExecutionGeneration,
      successorSpawnIncarnationId: launching.successorSpawnIncarnationId,
      launchEffectId: launching.launchEffectId,
    });
  });
  async function idleTodosFixture() {
    const f = await scaffoldTask(seeder.db, {
      withWorker: true,
      taskStatus: "running",
      coordinatorState: "unknown",
    });
    const worker = f.worker;
    if (!worker) throw new Error("missing worker");
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: f.accountId,
    });
    const authority = registerStubRuntimeSocket(runtimeId);
    await connectTestRuntime(seeder.db, runtimeId, { session: authority });
    const streamEpoch = crypto.randomUUID();
    await setRuntimeStateStream(seeder.db, runtimeId, { epoch: streamEpoch, sequence: 0 });
    await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, f.taskId));
    const incarnation = crypto.randomUUID();
    await seeder.db
      .update(agents)
      .set({ state: "idle", runtimeId, turnIncarnationId: incarnation, turnEpoch: 1 })
      .where(eq(agents.id, worker.id));
    await seeder.db.insert(todos).values({
      id: ulid(),
      taskId: f.taskId,
      seq: 1,
      content: "Finish the validation",
      createdByAgentId: worker.id,
      kind: "todo",
      targetType: "agent",
      targetAgentId: worker.id,
    });
    const nudge = (db: AppDb) =>
      maybeQueueIncompleteTodosNudge(db, {
        agent: {
          id: worker.id,
          taskId: f.taskId,
          runtimeId,
          executionGeneration: 0,
          turnIncarnationId: incarnation,
          wireName: worker.wireName,
        },
        idle: { executionGeneration: 0, spawnIncarnationId: incarnation, turnEpoch: 1 },
      });
    const reminders = () =>
      seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(
          and(
            eq(pendingAgentInputs.targetAgentId, worker.id),
            eq(pendingAgentInputs.kind, "incomplete_todos_nudge"),
          ),
        );
    return { f, worker, runtimeId, authority, streamEpoch, incarnation, nudge, reminders };
  }

  it("settles one incomplete-todos reminder and one charge for concurrent sweeps of one Idle", async () => {
    const t = await idleTodosFixture();
    const first = await env.session("idle-todos-first");
    const second = await env.session("idle-todos-second");
    const gate = gateBeforeCommit(first);
    const firstOp = t.nudge(gate.db);
    await gate.entered;
    const secondOp = t.nudge(second.db);
    try {
      await env.waitUntilBlocked(second, { operation: secondOp });
    } finally {
      gate.release();
    }
    expect(await Promise.all([firstOp, secondOp])).toEqual(["queued", "held"]);
    expect(await t.reminders()).toHaveLength(1);
    const [row] = await seeder.db.select().from(agents).where(eq(agents.id, t.worker.id));
    expect(row).toMatchObject({
      systemInputCount: 1,
      idleTodosNudgeKey: `0:${t.incarnation}:1`,
    });
    expect(await deadlockCount(env, [first, second])).toBe(0);
  });

  it("re-reads a worker review admitted while the coordinator's reminder waits on the task row", async () => {
    const t = await idleTodosFixture();
    const coordinatorIncarnation = crypto.randomUUID();
    await seeder.db
      .update(agents)
      .set({
        state: "idle",
        pid: 4243,
        runtimeId: t.runtimeId,
        turnIncarnationId: coordinatorIncarnation,
        turnEpoch: 2,
      })
      .where(eq(agents.id, t.f.coordinator.id));
    await seeder.db.insert(todos).values({
      id: ulid(),
      taskId: t.f.taskId,
      seq: 2,
      content: "submit_result with document ref",
      createdByAgentId: t.f.coordinator.id,
      kind: "todo",
      targetType: "agent",
      targetAgentId: t.f.coordinator.id,
    });
    const admission = await env.session("worker-review-admission");
    const reminder = await env.session("coordinator-reminder");
    const gate = gateBeforeCommit(admission);
    // Worker review admission locks the task row before it marks the worker.
    const admitted = gate.db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, t.f.taskId))
        .for(TASK_ROW_LOCK);
      await tx
        .update(agents)
        .set({ dreamingRequestedAt: new Date(), shutdownRequestedAt: new Date() })
        .where(eq(agents.id, t.worker.id));
    });
    await gate.entered;
    const reminded = maybeQueueIncompleteTodosNudge(reminder.db, {
      agent: {
        id: t.f.coordinator.id,
        taskId: t.f.taskId,
        runtimeId: t.runtimeId,
        executionGeneration: 0,
        turnIncarnationId: coordinatorIncarnation,
        wireName: "coordinator",
      },
      idle: { executionGeneration: 0, spawnIncarnationId: coordinatorIncarnation, turnEpoch: 2 },
    });
    const settled = Promise.allSettled([admitted, reminded]);
    try {
      await env.waitUntilBlocked(reminder, { operation: reminded });
    } finally {
      gate.release();
      await settled;
    }
    await admitted;
    expect(await reminded).toBe("deferred");
    const coordinatorReminders = await seeder.db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.targetAgentId, t.f.coordinator.id),
          eq(pendingAgentInputs.kind, "incomplete_todos_nudge"),
        ),
      );
    expect(coordinatorReminders).toHaveLength(0);
    const [row] = await seeder.db.select().from(agents).where(eq(agents.id, t.f.coordinator.id));
    expect(row).toMatchObject({ systemInputCount: 0, idleTodosNudgeKey: null });
    expect(await deadlockCount(env, [admission, reminder])).toBe(0);
  });

  for (const firstWriter of ["nudge", "snapshot"] as const)
    it(`incomplete-todos settlement and a reconnect snapshot serialize when ${firstWriter} goes first`, async () => {
      const t = await idleTodosFixture();
      const holder = await env.session(`idle-todos-${firstWriter}-holder`);
      const waiter = await env.session(`idle-todos-${firstWriter}-waiter`);
      const gate = gateBeforeCommit(holder);
      const reconcile = (db: AppDb) =>
        reconcileActiveAgents(db, {
          runtimeId: t.runtimeId,
          authority: t.authority,
          signal: activeAgentsSignal(
            [
              {
                agentId: String(t.worker.id),
                state: "idle",
                pid: 4242,
                executionGeneration: 0,
                spawnIncarnationId: t.incarnation,
                turnEpoch: 1,
              },
            ],
            t.authority.connectionId,
            { streamEpoch: t.streamEpoch, stateSequenceHighWater: 0 },
          ),
        });
      const firstOp = firstWriter === "nudge" ? t.nudge(gate.db) : reconcile(gate.db);
      const firstSettled = Promise.allSettled([firstOp]);
      await gate.entered;
      const secondOp = firstWriter === "nudge" ? reconcile(waiter.db) : t.nudge(waiter.db);
      const secondSettled = Promise.allSettled([secondOp]);
      try {
        await env.waitUntilBlocked(waiter, { operation: secondOp });
      } finally {
        gate.release();
        await Promise.all([firstSettled, secondSettled]);
      }
      expect((await firstSettled)[0].status).toBe("fulfilled");
      expect((await secondSettled)[0].status).toBe("fulfilled");
      expect(await t.reminders()).toHaveLength(1);
      expect(await deadlockCount(env, [holder, waiter])).toBe(0);
    });
});
