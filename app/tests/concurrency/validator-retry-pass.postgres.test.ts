import { pauseTaskExecution } from "@/server/engine/task-pause";
import { maybeRecycleValidator } from "@/server/engine/validator-session-lifecycle";
import { confirmValidatorRecycleStop } from "@/server/task-state/effects/validator-recycle-confirmation";
import { runtimeSlotUsageSql } from "@/server/task-state/runtime-capacity";
import { reportFinding } from "@/server/engine/findings";
import { ulid } from "ulid";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
/**
 * A validator's pass across a provider retry, under real Postgres backends.
 *
 * A retryable provider error keeps the validator's running pass alive, and the
 * retry replacement rebinds it to the next execution generation. Three writers
 * can then reach the same pass: the loss settlement, the deferred-pass
 * promoter, and the validator's own completion. Each case below races one of
 * them against the retry path on two sessions:
 *
 *   1. a loss read at generation N against the replacement that rebinds the
 *      pass to N+1. The settlement re-checks the generation under the pass
 *      lock, so a terminal pass and a `continue` never coexist;
 *   2. the promoter against the resume, on a pass queued behind a due marker.
 *      The pass is never settled lost while the resume owns the row;
 *   3. the resume's permanent-refusal settlement against the validator's
 *      completion. Exactly one round-terminal fact is written;
 *   4. the replacement's own facts against the input sweep. The `continue`
 *      reaches the replacement when Spawned, or an obsolete old-process fact,
 *      commits before the spawn ACK, and never reaches a pass the validator
 *      completed in that window.
 *
 * A runtime drain is the marker-free variant: the exit of a draining instance
 * keeps the pass, and the reconnect resume binds it in the same generation.
 *
 * `setTestDb` pins the runtime-signal path to `signaller`; every racer runs on
 * its own session.
 */
import { and, eq, sql } from "drizzle-orm";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { RESUME_CONTINUE_NUDGE } from "@/server/engine/messages";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { resumeInterruptedAgents } from "@/server/engine/lifecycle";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";
import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";
import { flushBackgroundWork } from "@/server/engine/background";
import type { AppDb } from "@/server/db/client";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import {
  agents,
  events,
  pendingAgentInputs,
  runtimes,
  taskEffects,
  validations,
  validationFindings,
  validationRounds,
  todos,
  taskStates,
  taskAgentResumeOwners,
} from "@/server/db/schema";
import { setTestDb } from "@/server/db/client";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import { resumeRetryParkedAgent as armRetryParkedAgent } from "@/server/engine/scheduled-dispatch";
import { completeValidationPass, failRunningValidationsForAgent } from "@/server/engine/validation";
import { openRound, promoteDeferredValidationPasses } from "@/server/engine/validation-rounds";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { appendRuntimeAgentLifecycle } from "@/server/runtime/signals/lifecycle";
import {
  invalidateRuntimeSocketAuthority,
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
  stubRuntimeSocketForTests,
} from "@/server/runtime/connection";
import {
  makeWorkerValidator,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  seedSubmittedResultV2,
  type SeedSubmittedResultV2Result,
} from "../helpers/result-fixtures";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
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
    authorityForRuntime: actual.authorityForRuntime,
  });
});

type AdmittedCommand = RuntimeCommandBody;

/**
 * Commands whose send boundary admitted them, in send order. `beforeAck` runs
 * after the boundary and before the ACK returns to the sweep.
 */
const sent = vi.hoisted(() => ({
  admitted: [] as AdmittedCommand[],
  acknowledged: [] as AdmittedCommand[],
  beforeAck: null as ((command: AdmittedCommand) => Promise<void>) | null,
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return {
    ...actual,
    sendRuntimeCommand: checkedRuntimeCommandMock(
      async (...args: Parameters<typeof actual.sendRuntimeCommand>) => {
        const ack = await acceptRuntimeCommand(...args);
        const command = args[1];
        sent.admitted.push(command);
        await sent.beforeAck?.(command);
        sent.acknowledged.push(command);
        return ack;
      },
    ),
  };
});

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

import { sendRuntimeCommand } from "@/server/runtime/commands";

const MINUTE_MS = 60_000;

interface Fixture {
  s: ScaffoldResult;
  runtimeId: string;
  authority: SessionAuthority;
  validatorId: number;
  validatorWire: string;
  result: SeedSubmittedResultV2Result | null;
}

describePostgres("a validator pass across a provider retry under real contention", () => {
  let env: PostgresTestEnv;
  let signaller: PostgresSession;
  let contender: PostgresSession;
  let holder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "validator_retry_pass", schema: { kind: "app" } });
    signaller = await env.session("retry resume");
    contender = await env.session("validation writer");
    holder = await env.session("pass row holder");
    setTestDb(signaller.db);
  }, 120_000);

  afterAll(async () => {
    await flushBackgroundWork();
    setTestDb(null);
    resetRuntimeConnectionsForTests();
    await env.destroy();
  });

  afterEach(() => {
    vi.mocked(sendRuntimeCommand).mockClear();
    sent.admitted.length = 0;
    sent.acknowledged.length = 0;
    sent.beforeAck = null;
  });

  /** A live validator on a connected runtime, optionally assessing its own Result. */
  async function fixture(submitResult = true): Promise<Fixture> {
    const db = signaller.db;
    const suffix = crypto.randomUUID().slice(0, 8);
    const s = await scaffoldTask(db, {
      freezeGitExecution: true,
      withWorker: true,
      taskStatus: "running",
      taskSlug: `validator-retry-${suffix}`,
    });
    if (!s.worker) throw new Error("validator fixture missing worker");
    await makeWorkerValidator(db, s.workerRoleId);
    const runtimeId = `runtime-${crypto.randomUUID()}`;
    await db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      lastUsageProbeAt: new Date(),
      availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
    });
    await setRuntimeStateStream(db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
    const authority = registerStubRuntimeSocket(runtimeId);
    await db
      .update(runtimes)
      .set({
        activeConnectionId: authority.connectionId,
        activeConnectionSeq: authority.activeConnectionSeq,
      })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(db, runtimeId, { session: authority });
    for (const agentId of [s.coordinator.id, s.worker.id]) {
      await db
        .update(agents)
        .set({
          runtimeId,
          state: "working",
          pid: 4242,
          turnIncarnationId: TEST_SPAWN_INCARNATION_ID,
          lastSpawnAt: new Date(Date.now() - 60 * MINUTE_MS),
          sessionId: `sess-${suffix}-${String(agentId)}`,
        })
        .where(eq(agents.id, agentId));
      await seedAgentLifecycleProjection(db, agentId);
    }
    const result = submitResult ? await seedSubmittedResultV2(db, s.taskId) : null;
    return {
      s,
      runtimeId,
      authority,
      validatorId: s.worker.id,
      validatorWire: s.worker.wireName,
      result,
    };
  }

  async function openPass(f: Fixture): Promise<{ validationId: string; roundId: string }> {
    if (!f.result) throw new Error("missing submitted own-task Result");
    const opened = await openRound(signaller.db, {
      target: {
        kind: "result",
        taskId: f.s.taskId,
        resultId: f.result.resultId,
        attemptId: f.result.attemptId,
      },
      requester: { kind: "system", validatorOwnerTaskId: f.s.taskId },
      passes: [{ roleSlug: "dev", assignment: "Review the submitted result." }],
    });
    const validationId = opened.validations[0]?.validationId;
    if (!validationId) throw new Error("validation pass missing");
    return { validationId, roundId: opened.roundId };
  }

  /**
   * The validator consumed its assignment before the provider error armed a
   * retry marker. The round sent that assignment to the live validator when it
   * opened; only commands after this point count.
   */
  async function delivered(f: Fixture, validationId: string): Promise<void> {
    sent.admitted.length = 0;
    await signaller.db
      .delete(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, f.validatorId));
    await signaller.db
      .update(validations)
      .set({ deliveredAt: new Date() })
      .where(eq(validations.id, validationId));
  }

  /**
   * The old process exited after the resume's stop, and its overload marker is
   * due. The replacement branch of `resumeRetryParkedAgent` takes this row.
   */
  async function exitedWithDueMarker(f: Fixture): Promise<number> {
    const [current] = await signaller.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.validatorId))
      .limit(1);
    if (!current?.lastLifecycleEventId || !current.turnIncarnationId) {
      throw new Error("validator process identity missing");
    }
    await signaller.db.transaction((tx) =>
      appendAndProjectAgentLifecycle(tx, {
        taskId: f.s.taskId,
        agentId: current.id,
        dedupeKey: `validator-retry-pass-exit:${String(current.id)}`,
        previousLifecycleEventId: current.lastLifecycleEventId,
        source: "runtime",
        payload: {
          type: "AgentLifecycleExited",
          agentId: current.id,
          runtimeId: f.runtimeId,
          executionGeneration: current.executionGeneration,
          spawnIncarnationId: current.turnIncarnationId,
          exitCode: 0,
          signal: null,
          reason: "stopped",
        },
      }),
    );
    await signaller.db
      .update(agents)
      .set({ retryNotBefore: new Date(Date.now() - MINUTE_MS), retryReason: "overloaded" })
      .where(eq(agents.id, f.validatorId));
    return current.executionGeneration;
  }

  function admittedCommands(type: string, agentId: number): AdmittedCommand[] {
    return sent.admitted.filter(
      (command) =>
        command.type === type && "agentId" in command && command.agentId === String(agentId),
    );
  }

  function continueInputs(agentId: number): AdmittedCommand[] {
    return admittedCommands("SendInput", agentId).filter(
      (command) => command.type === "SendInput" && command.text === RESUME_CONTINUE_NUDGE,
    );
  }

  function reviewAssignmentInputs(agentId: number): AdmittedCommand[] {
    return admittedCommands("SendInput", agentId).filter(
      (command) => command.type === "SendInput" && command.text.startsWith("Review task: "),
    );
  }

  function holdReplacementAck(f: Fixture) {
    const framed = barrier();
    const ack = barrier();
    sent.beforeAck = async (command) => {
      if (command.type === "SpawnAgent" && command.agentId === String(f.validatorId)) {
        framed.release();
        await ack.wait;
      }
      if (command.type === "SendInput" && command.agentId === String(f.validatorId))
        expect(
          sent.acknowledged.filter(
            (accepted) =>
              accepted.type === "SpawnAgent" && accepted.agentId === String(f.validatorId),
          ),
        ).toHaveLength(1);
    };
    return { framed, ack };
  }

  async function acceptedReplacement(f: Fixture, generation: number) {
    const spawns = admittedCommands("SpawnAgent", f.validatorId);
    expect(spawns).toHaveLength(1);
    const spawn = spawns[0];
    if (spawn?.type !== "SpawnAgent") throw new Error("Replacement spawn missing");
    expect(spawn.executionGeneration).toBe(generation);
    expect(spawn.spawnIncarnationId).not.toBe(TEST_SPAWN_INCARNATION_ID);
    const [replacement] = await signaller.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.validatorId));
    expect(replacement).toMatchObject({
      pid: null,
      executionGeneration: generation,
      turnIncarnationId: spawn.spawnIncarnationId,
      runtimeSpawnAcceptedIncarnationId: spawn.spawnIncarnationId,
    });
    return spawn;
  }

  /** The replacement reports AgentSpawned and its first Idle; held input then frames. */
  async function startedReplacement(
    f: Fixture,
    spawn: { executionGeneration: number; spawnIncarnationId: string },
  ) {
    const context = () =>
      testSignalContext({
        runtimeId: f.runtimeId,
        connectionId: f.authority.connectionId,
        sessionAuthority: f.authority,
        signalId: crypto.randomUUID(),
      });
    const identity = {
      agentId: String(f.validatorId),
      executionGeneration: spawn.executionGeneration,
      spawnIncarnationId: spawn.spawnIncarnationId,
      turnEpoch: 0,
    };
    await handleRuntimeSignal(
      identifiedRuntimeSignal({ type: "AgentSpawned", ...identity, pid: 7331 }),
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
    // A runtime_input that waited for process evidence frames on the next pass.
    const inputs = await signaller.db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.agentId, String(f.validatorId)),
          eq(taskEffects.effectKind, "runtime_input"),
          eq(taskEffects.state, "pending"),
        ),
      );
    for (const input of inputs)
      await rearmEffect(signaller.db, input.id, { availableAt: new Date(0) });
    await runEffectSweep(signaller.db, {
      effectIds: inputs.map((input) => input.id),
      kinds: ["runtime_input"],
    });
  }

  async function committedPass(validationId: string) {
    const [row] = await env.readCommitted<{
      status: string;
      validator_execution_generation: number;
    }>("SELECT status, validator_execution_generation FROM validations WHERE id = $1", [
      validationId,
    ]);
    if (!row) throw new Error("validation pass missing");
    return row;
  }

  async function resumeRetryParkedAgent(db: AppDb, input: { agentId: number }): Promise<void> {
    await armRetryParkedAgent(db, input);
    const effects = await db
      .select({ id: taskEffects.id })
      .from(taskEffects)
      .where(eq(taskEffects.agentId, String(input.agentId)));
    await runEffectSweep(db, {
      effectIds: effects.map((effect) => effect.id),
      kinds: ["runtime_wake"],
    });
    await runEffectSweep(db, {
      effectIds: effects.map((effect) => effect.id),
      kinds: ["runtime_input"],
    });
  }

  async function committedGeneration(agentId: number): Promise<number> {
    const [row] = await env.readCommitted<{ execution_generation: number }>(
      "SELECT execution_generation FROM agents WHERE id = $1",
      [agentId],
    );
    if (!row) throw new Error("agent row missing");
    return row.execution_generation;
  }

  async function crossGoalPass(f: Fixture) {
    await updateTaskPolicy(signaller.db, f.s.taskId, { kind: "goal", requirePlanApproval: false });
    const child = await scaffoldTask(signaller.db, {
      accountId: f.s.accountId,
      userId: f.s.userId,
      withWorker: false,
      coordinatorState: "unknown",
      taskNumber: 2,
      taskSlug: `paused-child-${ulid().slice(-16)}`,
      taskStatus: "running",
    });
    await updateTaskPolicy(signaller.db, child.taskId, {
      projectId: f.s.projectId,
      relatedTaskId: f.s.taskId,
      goalTaskId: f.s.taskId,
    });
    const result = await seedSubmittedResultV2(signaller.db, child.taskId);
    const round = await openRound(signaller.db, {
      target: {
        kind: "result",
        taskId: child.taskId,
        resultId: result.resultId,
        attemptId: result.attemptId,
      },
      requester: {
        kind: "goalie",
        validatorOwnerTaskId: f.s.taskId,
        requesterTaskId: f.s.taskId,
        requestedByAgentId: f.s.coordinator.id,
      },
      passes: [{ roleSlug: "dev", assignment: "Review exact child while hosted on goal." }],
    });
    const validationId = round.validations[0]?.validationId;
    if (!validationId) throw new Error("missing child review pass");
    return { validationId, roundId: round.roundId, childTaskId: child.taskId };
  }
  async function runtimeUsage(f: Fixture) {
    return (
      await signaller.db.execute<{ used: number }>(
        sql`SELECT ${runtimeSlotUsageSql(f.runtimeId)} AS used`,
      )
    ).rows[0]?.used;
  }

  it.each(["own", "target", "goal"] as const)(
    "pause of %s scope wins the final validator completion without consuming pass work",
    async (scope) => {
      const f = await fixture(scope === "own");
      const opened =
        scope === "own"
          ? { ...(await openPass(f)), childTaskId: f.s.taskId }
          : await crossGoalPass(f);
      await delivered(f, opened.validationId);
      await reportFinding(signaller.db, {
        validationId: opened.validationId,
        callerAgentId: f.validatorId,
        commandId: `pause-finding:${opened.validationId}`,
        severity: "MINOR",
        title: "Retain this finding across pause",
      });
      const [pass] = await signaller.db
        .select()
        .from(validations)
        .where(eq(validations.id, opened.validationId));
      if (!pass?.assignmentTodoId) throw new Error("missing accepted pass assignment");
      const findings = await signaller.db
        .select()
        .from(validationFindings)
        .where(eq(validationFindings.validationId, pass.id));
      expect(findings).toHaveLength(1);
      const beforeUsage = await runtimeUsage(f);
      const targetTaskId = scope === "target" ? opened.childTaskId : f.s.taskId;
      const gate = gateBeforeCommit(holder);
      const pause = pauseTaskExecution(gate.db, {
        taskId: targetTaskId,
        userId: f.s.userId,
        commandId: ulid(),
      });
      const pauseDrained = Promise.allSettled([pause]);
      let completion: ReturnType<typeof completeValidationPass> | undefined;
      let drained: Promise<object> | undefined;
      try {
        await gate.entered;
        completion = completeValidationPass(contender.db, {
          validationId: pass.id,
          todoId: pass.assignmentTodoId,
          summary: "must not settle while paused",
          senderAgentId: f.validatorId,
          senderWire: f.validatorWire,
          commandId: ulid(),
        });
        drained = Promise.allSettled([completion]);
        expect(await env.waitUntilBlocked(contender, { operation: completion })).toContain(
          holder.pid,
        );
      } finally {
        gate.release();
        await pauseDrained;
        await drained;
      }
      await pause;
      await expect(completion).rejects.toThrow(
        "Task paused by user. Use `todos raise --content TEXT` if you are blocked",
      );
      expect(
        (await signaller.db.select().from(validations).where(eq(validations.id, pass.id)))[0],
      ).toEqual(pass);
      expect(
        await signaller.db
          .select()
          .from(validationFindings)
          .where(eq(validationFindings.validationId, pass.id)),
      ).toEqual(findings);
      const [todo] = await signaller.db
        .select()
        .from(todos)
        .where(eq(todos.id, pass.assignmentTodoId));
      expect(todo).toMatchObject({ completed: false, resolution: null });
      const [round] = await signaller.db
        .select()
        .from(validationRounds)
        .where(eq(validationRounds.id, opened.roundId));
      expect(round?.status).toBe("running");
      expect(await runtimeUsage(f)).toBe(beforeUsage);
      expect(admittedCommands("SpawnAgent", f.validatorId)).toEqual([]);
      expect(continueInputs(f.validatorId)).toEqual([]);
      if (scope === "target") {
        expect(
          (await signaller.db.select().from(taskStates).where(eq(taskStates.taskId, f.s.taskId)))[0]
            ?.pausedAt,
        ).toBeNull();
        const [validator] = await signaller.db
          .select()
          .from(agents)
          .where(eq(agents.id, f.validatorId));
        expect(validator?.intentionalStopAt).not.toBeNull();
      }
    },
  );

  it.each(["own", "target", "goal"] as const)(
    "paused %s applicability leaves a deferred pass queued without a ghost slot",
    async (scope) => {
      const f = await fixture(scope === "own");
      const generation = await exitedWithDueMarker(f);
      const opened =
        scope === "own"
          ? { ...(await openPass(f)), childTaskId: f.s.taskId }
          : await crossGoalPass(f);
      const [before] = await signaller.db
        .select()
        .from(validations)
        .where(eq(validations.id, opened.validationId));
      expect(before?.status).toBe("queued");
      const beforeUsage = await runtimeUsage(f);
      const [agentBefore] = await signaller.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.validatorId));
      const gate = gateBeforeCommit(holder);
      const pause = pauseTaskExecution(gate.db, {
        taskId: scope === "target" ? opened.childTaskId : f.s.taskId,
        userId: f.s.userId,
        commandId: ulid(),
      });
      const pauseDrained = Promise.allSettled([pause]);
      let promotion: ReturnType<typeof promoteDeferredValidationPasses> | undefined;
      let drained: Promise<object> | undefined;
      try {
        await gate.entered;
        promotion = promoteDeferredValidationPasses(contender.db, f.validatorId);
        drained = Promise.allSettled([promotion]);
        expect(await env.waitUntilBlocked(contender, { operation: promotion })).toContain(
          holder.pid,
        );
      } finally {
        gate.release();
        await pauseDrained;
        await drained;
      }
      await pause;
      await promotion;
      expect(
        (
          await signaller.db
            .select()
            .from(validations)
            .where(eq(validations.id, opened.validationId))
        )[0],
      ).toEqual(before);
      const [agent] = await signaller.db.select().from(agents).where(eq(agents.id, f.validatorId));
      expect(agent).toMatchObject({
        executionGeneration: generation,
        turnIncarnationId: agentBefore?.turnIncarnationId,
        restartAttempts: agentBefore?.restartAttempts,
        retryNotBefore: agentBefore?.retryNotBefore,
        retryReason: "overloaded",
      });
      expect(await runtimeUsage(f)).toBe(beforeUsage);
      expect(admittedCommands("SpawnAgent", f.validatorId)).toEqual([]);
      expect(reviewAssignmentInputs(f.validatorId)).toEqual([]);
      const owners = await signaller.db
        .select()
        .from(taskAgentResumeOwners)
        .where(eq(taskAgentResumeOwners.agentId, f.validatorId));
      expect(owners).toHaveLength(1);
      expect(owners[0]?.state).toBe("remembered");
    },
  );

  it("a confirmed validator recycle stop cannot advance generation or quiesce a paused task", async () => {
    const f = await fixture();
    await maybeRecycleValidator(signaller.db, String(f.validatorId), true);
    const [effect] = await signaller.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, f.s.taskId),
          eq(taskEffects.effectKind, "runtime_stop"),
          sql`${taskEffects.payload}->>'validatorRecycleToken' IS NOT NULL`,
        ),
      );
    if (!effect) throw new Error("missing exact recycle stop");
    const [before] = await signaller.db.select().from(agents).where(eq(agents.id, f.validatorId));
    const gate = gateBeforeCommit(holder);
    const pause = pauseTaskExecution(gate.db, {
      taskId: f.s.taskId,
      userId: f.s.userId,
      commandId: ulid(),
    });
    const pauseDrained = Promise.allSettled([pause]);
    let confirmation: ReturnType<typeof confirmValidatorRecycleStop> | undefined;
    let drained: Promise<object> | undefined;
    try {
      await gate.entered;
      confirmation = confirmValidatorRecycleStop(contender.db, effect);
      drained = Promise.allSettled([confirmation]);
      expect(await env.waitUntilBlocked(contender, { operation: confirmation })).toContain(
        holder.pid,
      );
    } finally {
      gate.release();
      await pauseDrained;
      await drained;
    }
    await pause;
    expect(await confirmation).toBe("not_applicable");
    const [after] = await signaller.db.select().from(agents).where(eq(agents.id, f.validatorId));
    expect(after).toMatchObject({
      executionGeneration: before?.executionGeneration,
      turnIncarnationId: before?.turnIncarnationId,
      pid: before?.pid,
      validatorRecycleToken: before?.validatorRecycleToken,
      validatorRecycleStopConfirmedAt: null,
    });
    expect(
      (await signaller.db.select().from(taskEffects).where(eq(taskEffects.id, effect.id)))[0]
        ?.state,
    ).toBe(effect.state);
    expect(admittedCommands("SpawnAgent", f.validatorId)).toEqual([]);
  });

  it("a loss read before the replacement leaves the rebound pass running", async () => {
    const f = await fixture();
    const { validationId } = await openPass(f);
    await delivered(f, validationId);
    const oldGeneration = await exitedWithDueMarker(f);
    const { framed, ack } = holdReplacementAck(f);

    // The loss writer reads its candidates at N; the replacement commits the
    // rebind to N+1 on another backend before the loss settles.
    const loss = failRunningValidationsForAgent(
      contender.db,
      f.validatorId,
      oldGeneration,
      undefined,
      false,
      undefined,
      undefined,
      { afterCandidates: () => resumeRetryParkedAgent(signaller.db, { agentId: f.validatorId }) },
    );

    try {
      await Promise.race([
        framed.wait,
        loss.then(() => {
          throw new Error("Replacement did not reach SpawnAgent");
        }),
      ]);
      expect(continueInputs(f.validatorId)).toHaveLength(0);
      ack.release();
      await loss;
      expect(await committedGeneration(f.validatorId)).toBe(oldGeneration + 1);
      expect(await committedPass(validationId)).toEqual({
        status: "running",
        validator_execution_generation: oldGeneration + 1,
      });
      const spawn = await acceptedReplacement(f, oldGeneration + 1);
      // The accepted ACK is not process evidence: the nudge waits for AgentSpawned.
      expect(continueInputs(f.validatorId)).toEqual([]);
      await startedReplacement(f, spawn);
      expect(continueInputs(f.validatorId)).toEqual([
        expect.objectContaining({
          type: "SendInput",
          agentId: String(f.validatorId),
          text: RESUME_CONTINUE_NUDGE,
          expectedExecutionGeneration: oldGeneration + 1,
          expectedSpawnIncarnationId: spawn.spawnIncarnationId,
        }),
      ]);
      expect(reviewAssignmentInputs(f.validatorId)).toHaveLength(0);
    } finally {
      ack.release();
      await loss;
    }
  });

  /**
   * The runtime reports the replacement before its SpawnAgent ACK reaches the
   * wake sweep, on another backend. `after` runs once Spawned has committed.
   */
  function spawnedBeforeAck(f: Fixture, after?: () => Promise<void>): void {
    sent.beforeAck = async (command) => {
      if (command.type !== "SpawnAgent" || command.agentId !== String(f.validatorId)) return;
      const [current] = await contender.db
        .select()
        .from(agents)
        .where(eq(agents.id, f.validatorId))
        .limit(1);
      if (!current?.lastLifecycleEventId || !current.turnIncarnationId) {
        throw new Error("replacement identity missing");
      }
      const { lastLifecycleEventId, turnIncarnationId, executionGeneration } = current;
      await contender.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: f.s.taskId,
          agentId: current.id,
          dedupeKey: `validator-retry-pass-spawned:${String(current.id)}`,
          previousLifecycleEventId: lastLifecycleEventId,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            agentId: current.id,
            runtimeId: f.runtimeId,
            executionGeneration,
            spawnIncarnationId: turnIncarnationId,
            pid: 5252,
            turnEpoch: 0,
          },
        }),
      );
      await after?.();
    };
  }

  async function committedPid(agentId: number): Promise<number | null> {
    const [row] = await env.readCommitted<{ pid: number | null }>(
      "SELECT pid FROM agents WHERE id = $1",
      [agentId],
    );
    return row?.pid ?? null;
  }

  it("the continue survives a Spawned fact committed before the spawn ACK returns", async () => {
    const f = await fixture();
    const { validationId } = await openPass(f);
    await delivered(f, validationId);
    const oldGeneration = await exitedWithDueMarker(f);
    spawnedBeforeAck(f);

    await resumeRetryParkedAgent(signaller.db, { agentId: f.validatorId });

    expect(admittedCommands("SpawnAgent", f.validatorId)).toHaveLength(1);
    expect(await committedPass(validationId)).toEqual({
      status: "running",
      validator_execution_generation: oldGeneration + 1,
    });
    expect(await committedPid(f.validatorId)).toBe(5252);
    expect(continueInputs(f.validatorId)).toHaveLength(1);
  });

  it("the continue survives an obsolete old-process fact journaled before it", async () => {
    const f = await fixture();
    const { validationId } = await openPass(f);
    await delivered(f, validationId);
    const oldGeneration = await exitedWithDueMarker(f);
    spawnedBeforeAck(f, async () => {
      const journaled = await contender.db.transaction((tx) =>
        appendRuntimeAgentLifecycle(tx, {
          taskId: f.s.taskId,
          agentId: f.validatorId,
          signalId: `validator-retry-pass-late-exit:${String(f.validatorId)}`,
          obsoleteReason: "execution_generation_mismatch",
          payload: {
            type: "AgentLifecycleExited",
            agentId: f.validatorId,
            runtimeId: f.runtimeId,
            executionGeneration: oldGeneration,
            spawnIncarnationId: TEST_SPAWN_INCARNATION_ID,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
      expect(journaled.applied).toBe(false);
    });

    await resumeRetryParkedAgent(signaller.db, { agentId: f.validatorId });

    expect(admittedCommands("SpawnAgent", f.validatorId)).toHaveLength(1);
    expect(await committedPass(validationId)).toEqual({
      status: "running",
      validator_execution_generation: oldGeneration + 1,
    });
    expect(await committedPid(f.validatorId)).toBe(5252);
    expect(continueInputs(f.validatorId)).toHaveLength(1);
  });

  it("no continue reaches a pass completed while the spawn ACK was delayed", async () => {
    const f = await fixture();
    const { validationId } = await openPass(f);
    await delivered(f, validationId);
    const [pass] = await signaller.db
      .select({ todoId: validations.assignmentTodoId })
      .from(validations)
      .where(eq(validations.id, validationId));
    if (!pass?.todoId) throw new Error("assignment todo missing");
    const todoId = pass.todoId;
    const oldGeneration = await exitedWithDueMarker(f);
    spawnedBeforeAck(f, async () => {
      await completeValidationPass(contender.db, {
        validationId,
        todoId,
        summary: "Review complete",
        senderAgentId: f.validatorId,
        senderWire: f.validatorWire,
        commandId: `validator-retry-pass-complete:${validationId}`,
      });
    });

    await resumeRetryParkedAgent(signaller.db, { agentId: f.validatorId });

    expect(admittedCommands("SpawnAgent", f.validatorId)).toHaveLength(1);
    expect(await committedPass(validationId)).toEqual({
      status: "completed",
      validator_execution_generation: oldGeneration + 1,
    });
    // The completed pass recycles its instance: the respawned process is
    // stopped, keeping its session, instead of receiving the continue.
    const [recycled] = await env.readCommitted<{
      pid: number | null;
      validator_recycle_token: string | null;
    }>("SELECT pid, validator_recycle_token FROM agents WHERE id = $1", [f.validatorId]);
    expect(recycled).toEqual({
      pid: null,
      validator_recycle_token: `validator:${String(f.validatorId)}:recycle:${String(oldGeneration + 1)}`,
    });
    expect(continueInputs(f.validatorId)).toHaveLength(0);
  });

  it("a loss blocked on the pass row re-checks the generation after the rebind commits", async () => {
    const f = await fixture();
    const { validationId } = await openPass(f);
    await delivered(f, validationId);
    const [before] = await signaller.db
      .select({ generation: agents.executionGeneration })
      .from(agents)
      .where(eq(agents.id, f.validatorId));
    const oldGeneration = before?.generation ?? 0;

    // The replacement's rebind, held uncommitted on the pass row.
    const rebound = barrier();
    const commit = barrier();
    const holding = holder.db.transaction(async (tx) => {
      await tx
        .update(validations)
        .set({ validatorExecutionGeneration: oldGeneration + 1 })
        .where(
          and(
            eq(validations.id, validationId),
            eq(validations.status, "running"),
            eq(validations.validatorExecutionGeneration, oldGeneration),
          ),
        );
      rebound.release();
      await commit.wait;
    });
    await rebound.wait;

    const loss = failRunningValidationsForAgent(contender.db, f.validatorId, oldGeneration);
    const blockers = await env.waitUntilBlocked(contender, { timeoutMs: 10_000 });
    expect(blockers).toContain(holder.pid);
    expect(await settleState(loss)).toBe("pending");

    commit.release();
    await holding;
    await loss;

    expect(await committedPass(validationId)).toEqual({
      status: "running",
      validator_execution_generation: oldGeneration + 1,
    });
  });

  it("racing the loss and the replacement never leaves a continue on a terminal pass", async () => {
    const f = await fixture();
    const { validationId } = await openPass(f);
    await delivered(f, validationId);
    const oldGeneration = await exitedWithDueMarker(f);

    const start = barrier();
    await Promise.all([
      start.wait.then(() =>
        failRunningValidationsForAgent(contender.db, f.validatorId, oldGeneration),
      ),
      start.wait.then(() => resumeRetryParkedAgent(signaller.db, { agentId: f.validatorId })),
      Promise.resolve().then(() => {
        start.release();
      }),
    ]);

    const pass = await committedPass(validationId);
    if (pass.status === "running")
      expect(pass.validator_execution_generation).toBe(oldGeneration + 1);

    // ACK alone cannot admit input. Report the process for either race
    // outcome that spawned one, so a terminal pass is checked after the gate too.
    expect(continueInputs(f.validatorId)).toHaveLength(0);
    if (pass.status === "running" || admittedCommands("SpawnAgent", f.validatorId).length > 0) {
      const spawn = await acceptedReplacement(f, oldGeneration + 1);
      await startedReplacement(f, spawn);
    }
    expect(continueInputs(f.validatorId)).toHaveLength(pass.status === "running" ? 1 : 0);
  });

  it("the promoter never settles a queued pass lost while the resume owns the validator", async () => {
    const f = await fixture();
    const oldGeneration = await exitedWithDueMarker(f);
    // Submission while the marker is armed queues the pass behind the resume.
    const { validationId } = await openPass(f);
    expect(await committedPass(validationId)).toEqual({
      status: "queued",
      validator_execution_generation: 0,
    });

    const start = barrier();
    const { framed: spawnFramed, ack: spawnAck } = holdReplacementAck(f);
    const operations = Promise.all([
      start.wait.then(() => promoteDeferredValidationPasses(contender.db, f.validatorId)),
      start.wait.then(() => resumeRetryParkedAgent(signaller.db, { agentId: f.validatorId })),
      Promise.resolve().then(() => {
        start.release();
      }),
    ]);
    try {
      await Promise.race([
        spawnFramed.wait,
        operations.then(() => {
          throw new Error("Replacement did not reach SpawnAgent");
        }),
      ]);
      expect(continueInputs(f.validatorId)).toHaveLength(0);
      expect(reviewAssignmentInputs(f.validatorId)).toHaveLength(0);
      spawnAck.release();
      const [promotion] = await operations;
      expect(promotion.settled).toEqual([]);
      expect((await committedPass(validationId)).status).not.toBe("unavailable");

      // Whichever order they ran in, the next promotion binds the replacement.
      await promoteDeferredValidationPasses(contender.db, f.validatorId);
      expect(await committedGeneration(f.validatorId)).toBe(oldGeneration + 1);
      expect(await committedPass(validationId)).toEqual({
        status: "running",
        validator_execution_generation: oldGeneration + 1,
      });
      const spawn = await acceptedReplacement(f, oldGeneration + 1);
      // The accepted ACK is not process evidence: the assignment waits for AgentSpawned.
      expect(reviewAssignmentInputs(f.validatorId)).toEqual([]);
      await startedReplacement(f, spawn);
      expect(continueInputs(f.validatorId)).toHaveLength(0);
      expect(reviewAssignmentInputs(f.validatorId)).toEqual([
        expect.objectContaining({
          type: "SendInput",
          agentId: String(f.validatorId),
          expectedExecutionGeneration: oldGeneration + 1,
          expectedSpawnIncarnationId: spawn.spawnIncarnationId,
        }),
      ]);
      const inputs = await signaller.db
        .select()
        .from(taskEffects)
        .where(
          and(
            eq(taskEffects.agentId, String(f.validatorId)),
            eq(taskEffects.effectKind, "runtime_input"),
          ),
        );
      expect(inputs).toEqual([]);
      const assignment = reviewAssignmentInputs(f.validatorId)[0];
      if (assignment?.type !== "SendInput" || !assignment.deliveryAttemptId)
        throw new Error("Claimed review assignment missing");
      expect(assignment.text).toContain("Review the submitted result.");
      expect(
        await consumeDeliveredInput(signaller.db, {
          agentId: f.validatorId,
          executionGeneration: oldGeneration + 1,
          spawnIncarnationId: spawn.spawnIncarnationId,
          deliveryAttemptId: assignment.deliveryAttemptId,
        }),
      ).toBe(true);
      const remaining = await signaller.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.targetAgentId, f.validatorId));
      expect(remaining).toEqual([]);
      // The accepted replacement gets fresh work before Idle, never a stale continue.
      await promoteDeferredValidationPasses(contender.db, f.validatorId);
      await resumeRetryParkedAgent(signaller.db, { agentId: f.validatorId });
      await dispatchPendingInputsForAgent(signaller.db, f.validatorId, {
        runtimeId: f.runtimeId,
      });
      await flushBackgroundWork();
      expect(continueInputs(f.validatorId)).toHaveLength(0);
      expect(reviewAssignmentInputs(f.validatorId)).toHaveLength(1);
      expect(admittedCommands("SendInput", f.validatorId)).toHaveLength(1);
      expect(admittedCommands("SpawnAgent", f.validatorId)).toHaveLength(1);
    } finally {
      spawnAck.release();
      await operations;
    }
  });

  it("a draining runtime's validator exit keeps the pass for the reconnect resume", async () => {
    const f = await fixture();
    if (!f.result) throw new Error("missing submitted own-task Result");
    const { validationId, roundId } = await openPass(f);
    await delivered(f, validationId);
    const [pass] = await signaller.db
      .select({ todoId: validations.assignmentTodoId })
      .from(validations)
      .where(eq(validations.id, validationId));
    if (!pass?.todoId) throw new Error("assignment todo missing");
    const [validator] = await signaller.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.validatorId))
      .limit(1);
    if (!validator?.turnIncarnationId) throw new Error("validator process identity missing");
    const generation = validator.executionGeneration;
    const drainingInstance = crypto.randomUUID();
    await signaller.db
      .update(runtimes)
      .set({ activeInstanceId: drainingInstance })
      .where(eq(runtimes.id, f.runtimeId));
    const socket = stubRuntimeSocketForTests(f.runtimeId);
    if (!socket) throw new Error("runtime socket missing");
    const onSession = (authority: SessionAuthority) =>
      testSignalContext({
        ws: socket,
        runtimeId: f.runtimeId,
        connectionId: authority.connectionId,
        sessionAuthority: authority,
        signalId: crypto.randomUUID(),
      });

    // Pod roll: the runtime announces the drain, then stops its agents.
    await handleRuntimeSignal({ type: "RuntimeDraining" }, onSession(f.authority));
    const [drained] = await signaller.db
      .select({ drainingInstanceId: runtimes.drainingInstanceId })
      .from(runtimes)
      .where(eq(runtimes.id, f.runtimeId));
    expect(drained?.drainingInstanceId).toBe(drainingInstance);
    // The transport closes while the exit receipt is in flight: invalidation
    // drops the socket's routing identity before disconnect cleanup joins it.
    invalidateRuntimeSocketAuthority(
      f.runtimeId,
      f.authority.connectionId,
      f.authority.activeConnectionSeq,
      "runtime closed during drain",
    );
    await handleRuntimeSignal(
      identifiedRuntimeSignal({
        type: "AgentExited",
        agentId: String(f.validatorId),
        executionGeneration: generation,
        spawnIncarnationId: validator.turnIncarnationId,
        exitCode: null,
        signal: "SIGKILL",
        exitReason: "stopped",
      }),
      onSession(f.authority),
    );
    await runEffectSweep(signaller.db, { kinds: ["db_repair"] });

    const [exited] = await signaller.db
      .select()
      .from(agents)
      .where(eq(agents.id, f.validatorId))
      .limit(1);
    expect(exited).toMatchObject({ state: "unknown", pid: null, executionGeneration: generation });
    const [exitEvent] = exited?.lastLifecycleEventId
      ? await signaller.db.select().from(events).where(eq(events.id, exited.lastLifecycleEventId))
      : [];
    expect(exitEvent?.payload).toMatchObject({
      type: "AgentLifecycleExited",
      runtimeDraining: true,
    });
    expect(await committedPass(validationId)).toEqual({
      status: "running",
      validator_execution_generation: generation,
    });

    // The next instance connects, and reconnect resume takes the validator back.
    const next = registerStubRuntimeSocket(f.runtimeId);
    await signaller.db
      .update(runtimes)
      .set({
        activeConnectionId: next.connectionId,
        activeConnectionSeq: next.activeConnectionSeq,
        activeInstanceId: crypto.randomUUID(),
      })
      .where(eq(runtimes.id, f.runtimeId));
    await connectTestRuntime(signaller.db, f.runtimeId, { session: next });
    sent.admitted.length = 0;
    await resumeInterruptedAgents(signaller.db, { runtimeId: f.runtimeId, authority: next });
    await runEffectSweep(signaller.db, { kinds: ["runtime_spawn", "runtime_wake"] });

    const spawns = admittedCommands("SpawnAgent", f.validatorId);
    expect(spawns).toEqual([
      expect.objectContaining({ type: "SpawnAgent", executionGeneration: generation }),
    ]);
    expect(await committedGeneration(f.validatorId)).toBe(generation);

    // The resumed incarnation's report binds to the pass it was working on.
    await completeValidationPass(contender.db, {
      binding: {
        validationId,
        roundId,
        taskId: f.s.taskId,
        planId: null,
        attemptId: f.result.attemptId,
        todoId: pass.todoId,
        agentId: f.validatorId,
        executionGeneration: generation,
      },
      validationId,
      todoId: pass.todoId,
      summary: "Review complete",
      senderAgentId: f.validatorId,
      senderWire: f.validatorWire,
      commandId: `validator-drain-complete:${validationId}`,
    });
    expect((await committedPass(validationId)).status).toBe("completed");
  });

  it("a permanent refusal and the validator's completion write one round-terminal fact", async () => {
    const f = await fixture();
    const { validationId, roundId } = await openPass(f);
    await delivered(f, validationId);
    const [pass] = await signaller.db
      .select({ todoId: validations.assignmentTodoId })
      .from(validations)
      .where(eq(validations.id, validationId));
    if (!pass?.todoId) throw new Error("assignment todo missing");
    // Overloaded mid-pass, then retired: the resume will never come.
    await signaller.db
      .update(agents)
      .set({
        state: "errored",
        retryNotBefore: new Date(Date.now() - MINUTE_MS),
        retryReason: "overloaded",
        stopReason: RETIRED_STOP_REASON,
        intentionalStopAt: new Date(),
      })
      .where(eq(agents.id, f.validatorId));

    const start = barrier();
    const outcomes = await Promise.allSettled([
      start.wait.then(() => resumeRetryParkedAgent(signaller.db, { agentId: f.validatorId })),
      start.wait.then(() =>
        completeValidationPass(contender.db, {
          validationId,
          todoId: pass.todoId ?? "",
          summary: "Review complete",
          senderAgentId: f.validatorId,
          senderWire: f.validatorWire,
          commandId: `complete:${validationId}`,
        }),
      ),
      Promise.resolve().then(() => {
        start.release();
      }),
    ]);
    // The resume never fails; only the completion may lose to a settled pass.
    expect(outcomes[0]).toMatchObject({ status: "fulfilled" });

    const terminalFacts = await env.readCommitted<{ event_type: string }>(
      `SELECT event_type FROM events
        WHERE task_id = $1
          AND event_type IN ('RoundSettled', 'ValidationUnavailable')
          AND payload->>'roundId' = $2`,
      [f.s.taskId, roundId],
    );
    const [round] = await env.readCommitted<{ status: string }>(
      "SELECT status FROM validation_rounds WHERE id = $1",
      [roundId],
    );
    const settled = await committedPass(validationId);
    expect(terminalFacts).toHaveLength(1);
    if (settled.status === "completed") {
      expect(outcomes[1].status).toBe("fulfilled");
      expect(terminalFacts[0]?.event_type).toBe("RoundSettled");
      expect(round?.status).toBe("settled");
    } else {
      expect(["errored", "unavailable"]).toContain(settled.status);
      expect(terminalFacts[0]?.event_type).toBe("ValidationUnavailable");
      expect(round?.status).toBe("cancelled");
    }
  });
});
