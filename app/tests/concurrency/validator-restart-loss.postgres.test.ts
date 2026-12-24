import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { retireAgent } from "@/server/engine/agent-retire";
import {
  handleRuntimeSignal,
  parseRuntimeAgentExitRepairKey,
  runRuntimeAgentExitFollowup,
} from "@/server/runtime/signals";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { setTestDb } from "@/server/db/client";
import {
  identifiedRuntimeSignal,
  testSignalContext,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
/**
 * A user's Start on an errored validator, raced against another writer that
 * admits a pass for the same validator under the task row lock.
 *
 * Start keeps the execution generation, so the old process's exit settles
 * nothing; the passes it owned are captured, by exact id, inside the Start's
 * own admission transaction and settled by a durable repair. Both writers take
 * the task row first, so a holder on that row orders them:
 *
 *   1. Start first: the later pass belongs to the replacement and is never
 *      captured; the repair settles only the earlier pass.
 *   2. pass first: the pass committed before Start is the old process's and
 *      is captured with it.
 *
 * Final reads go through a connection outside the racers.
 */
import { ulid } from "ulid";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { agents, taskEffects } from "@/server/db/schema";
import { mcpSubmitPlan } from "@/server/engine/plan";
import { openRound } from "@/server/engine/validation-rounds";
import { requestBrowserAgentRespawn } from "@/server/engine/browser-agent-actions";
import { flushBackgroundWork } from "@/server/engine/background";
import {
  deferredPostCommitWork,
  type DeferredPostCommitWork,
} from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  connectTestRuntime,
  createTestRuntime,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";
import {
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

interface RestartFixture {
  scaffold: ScaffoldResult;
  planId: string;
  roundId: string;
  validatorId: number;
  validatorRoleName: string;
  passA: string;
}

describePostgres("a validator restart capturing the passes its stopped process owned", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let taskNumber = 4100;
  let serial = 9000;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "validator_restart_loss", schema: { kind: "app" } });
    seeder = await env.session("restart loss seeder");
  }, 180_000);

  afterAll(async () => {
    await flushBackgroundWork();
    await env.destroy();
  });

  /** An errored validator with a live process and one running pass (A). */
  async function fixture(): Promise<RestartFixture> {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `restart-loss-${String(taskNumber)}`,
      taskStatus: "planning",
      coordinatorState: "idle",
      requirePlanApproval: true,
    });
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: scaffold.accountId,
    });
    const topology = await createValidatorTopology(seeder.db, scaffold, {
      freezeExecution: true,
      count: 1,
      state: "working",
      runtimeIds: [runtimeId],
    });
    const [validator] = topology.validators;
    if (!validator) throw new Error("expected a validator");
    const submitted = await mcpSubmitPlan(
      seeder.db,
      buildMcpSession(scaffold, "coordinator", { requirePlanApproval: true }),
      "Plan under a restarted validator",
      { commandId: `submit-plan-${ulid()}`, currentPlanId: null },
    );
    const opened = await openRound(seeder.db, {
      target: { kind: "plan", taskId: scaffold.taskId, planId: submitted.planId },
      requester: {
        kind: "coordinator",
        validatorOwnerTaskId: scaffold.taskId,
        requestedByAgentId: scaffold.coordinator.id,
        requesterTaskId: scaffold.taskId,
      },
      passes: [{ roleSlug: validator.roleName, assignment: "Validate the plan", purpose: "fresh" }],
      commandId: `round-${ulid()}`,
    });
    const pass = opened.validations[0];
    if (pass?.status !== "running") throw new Error("expected a running pass");
    await seeder.db
      .update(agents)
      .set({
        state: "errored",
        errorType: "overloaded",
        lastErrorKind: "overloaded",
        pid: 4242,
        turnIncarnationId: crypto.randomUUID(),
      })
      .where(eq(agents.id, validator.agent.id));
    return {
      scaffold,
      planId: submitted.planId,
      roundId: opened.roundId,
      validatorId: validator.agent.id,
      validatorRoleName: validator.roleName,
      passA: pass.validationId,
    };
  }

  function start(session: PostgresSession, f: RestartFixture) {
    return requestBrowserAgentRespawn(session.db, {
      projectId: f.scaffold.projectId,
      taskId: f.scaffold.taskId,
      agentId: f.validatorId,
      commandId: `start-${ulid()}`,
      userId: f.scaffold.userId,
    });
  }

  /** Another admission writer: takes the task row, then commits a running pass B. */
  async function admitPass(session: PostgresSession, f: RestartFixture, passB: string) {
    serial += 1;
    await session.query("BEGIN");
    await session.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.scaffold.taskId]);
    await session.query(
      `INSERT INTO validations
         (id, project_id, number, task_id, plan_id, round_id, kind, status,
          validator_agent_id, validator_execution_generation)
       VALUES ($1, $2, $3, $4, $5, $6, 'plan', 'running', $7, 0)`,
      [passB, f.scaffold.projectId, serial, f.scaffold.taskId, f.planId, f.roundId, f.validatorId],
    );
    await session.query("COMMIT");
  }

  async function capturedIds(
    f: RestartFixture,
    prefix = "validator_restart_loss:",
  ): Promise<string[]> {
    const rows = await env.readCommitted<{ ids: string[] | null }>(
      `SELECT payload->'validatorRestartLoss'->'validationIds' AS ids
         FROM task_effects
        WHERE task_id = $1 AND effect_kind = 'db_repair'
          AND starts_with(origin_key, $2)`,
      [f.scaffold.taskId, prefix],
    );
    expect(rows).toHaveLength(1);
    return rows[0]?.ids ?? [];
  }

  async function settleRepair(f: RestartFixture, prefix = "validator_restart_loss:") {
    const repairs = await env.readCommitted<{ id: string }>(
      `SELECT id FROM task_effects
        WHERE task_id = $1 AND starts_with(origin_key, $2)`,
      [f.scaffold.taskId, prefix],
    );
    const id = repairs[0]?.id;
    if (!id) throw new Error("restart loss repair missing");
    await flushBackgroundWork();
    await runEffectSweep(seeder.db, { effectIds: [id], limit: 1 });
    await flushBackgroundWork();
  }

  async function statuses(a: string, b: string): Promise<Record<string, string>> {
    const rows = await env.readCommitted<{ id: string; status: string }>(
      "SELECT id, status FROM validations WHERE id IN ($1, $2)",
      [a, b],
    );
    return Object.fromEntries(rows.map((row) => [row.id, row.status]));
  }

  it("settles the exact removed pass and admits a new validation without a crash", async () => {
    const f = await fixture();
    const [before] = await seeder.db.select().from(agents).where(eq(agents.id, f.validatorId));
    if (!before?.runtimeId) throw new Error("Missing validator runtime");
    const runtimeId = before.runtimeId;
    await seeder.db.transaction((tx) =>
      requestAgentDataRemoval(tx, [
        {
          runtimeId,
          agentId: f.validatorId,
          scope: "checkout",
        },
      ]),
    );
    const row = await removalPending(seeder.db, runtimeId, f.validatorId);
    if (!row) throw new Error("Missing removal");
    await settleAgentDataRemoval(seeder.db, row, { done: true });
    const prefix = `validator_restart_loss:${row.id}`;
    expect(await capturedIds(f, prefix)).toEqual([f.passA]);
    await settleRepair(f, prefix);
    expect((await statuses(f.passA, f.passA))[f.passA]).not.toBe("running");
    const [agent] = await seeder.db.select().from(agents).where(eq(agents.id, f.validatorId));
    expect(agent).toMatchObject({
      pid: null,
      turnIncarnationId: null,
      restartAttempts: before.restartAttempts,
      autoStartCount: before.autoStartCount,
    });
    await connectTestRuntime(seeder.db, runtimeId);
    const reopened = await openRound(seeder.db, {
      target: { kind: "plan", taskId: f.scaffold.taskId, planId: f.planId },
      requester: {
        kind: "coordinator",
        validatorOwnerTaskId: f.scaffold.taskId,
        requestedByAgentId: f.scaffold.coordinator.id,
        requesterTaskId: f.scaffold.taskId,
      },
      passes: [
        {
          roleSlug: f.validatorRoleName,
          assignment: "Retry the validation",
          purpose: "fresh",
        },
      ],
      commandId: `round-${ulid()}`,
    });
    const next = reopened.validations[0];
    expect(next?.validationId).not.toBe(f.passA);
    expect(next?.status).toBe("running");
  });

  it("does not capture a pass committed after the Start", async () => {
    const f = await fixture();
    const holder = await env.session("start-first holder");
    const starter = await env.session("start-first starter");
    const writer = await env.session("start-first writer");
    const passB = ulid();

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.scaffold.taskId]);
    const starting = start(starter, f);
    expect(await env.waitUntilBlocked(starter)).toContain(holder.pid);
    const admitting = admitPass(writer, f, passB);
    expect(await env.waitUntilBlocked(writer)).not.toHaveLength(0);
    await holder.query("COMMIT");
    await Promise.all([starting, admitting]);

    expect(await capturedIds(f)).toEqual([f.passA]);
    await settleRepair(f);
    const after = await statuses(f.passA, passB);
    expect(after[f.passA]).not.toBe("running");
    expect(after[passB]).toBe("running");
    await Promise.all([holder.end(), starter.end(), writer.end()]);
  });

  it("captures a pass committed before the Start with the stopped process", async () => {
    const f = await fixture();
    const holder = await env.session("pass-first holder");
    const starter = await env.session("pass-first starter");
    const writer = await env.session("pass-first writer");
    const passB = ulid();

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.scaffold.taskId]);
    const admitting = admitPass(writer, f, passB);
    expect(await env.waitUntilBlocked(writer)).toContain(holder.pid);
    const starting = start(starter, f);
    expect(await env.waitUntilBlocked(starter)).not.toHaveLength(0);
    await holder.query("COMMIT");
    await Promise.all([admitting, starting]);

    expect(await capturedIds(f)).toEqual([f.passA, passB].sort());
    await settleRepair(f);
    const after = await statuses(f.passA, passB);
    expect(after[f.passA]).not.toBe("running");
    expect(after[passB]).not.toBe("running");
    await Promise.all([holder.end(), starter.end(), writer.end()]);
  });

  async function retire(session: PostgresSession, f: RestartFixture) {
    const [agent] = await session.db.select().from(agents).where(eq(agents.id, f.validatorId));
    if (!agent) throw new Error("validator missing");
    await retireAgent(session.db, agent, { reason: "retire validator", source: "system" });
  }

  async function prepareExit(f: RestartFixture) {
    const [agent] = await seeder.db.select().from(agents).where(eq(agents.id, f.validatorId));
    if (!agent?.runtimeId || !agent.turnIncarnationId)
      throw new Error("validator identity missing");
    const identity = {
      agentId: agent.id,
      runtimeId: agent.runtimeId,
      executionGeneration: agent.executionGeneration,
      spawnIncarnationId: agent.turnIncarnationId,
    };
    await seeder.db.transaction(async (tx) => {
      const request = await appendAndProjectAgentLifecycle(tx, {
        taskId: f.scaffold.taskId,
        agentId: agent.id,
        dedupeKey: `exit-ready:${ulid()}`,
        previousLifecycleEventId: agent.lastLifecycleEventId,
        source: "system",
        payload: { type: "AgentLifecycleSpawnRequested", ...identity },
      });
      await appendAndProjectAgentLifecycle(tx, {
        taskId: f.scaffold.taskId,
        agentId: agent.id,
        dedupeKey: `exit-spawned:${ulid()}`,
        previousLifecycleEventId: request.event.id,
        source: "runtime",
        payload: { type: "AgentLifecycleSpawned", ...identity, pid: 4242, turnEpoch: 0 },
      });
    });
    await setRuntimeStateStream(seeder.db, identity.runtimeId, {
      epoch: TEST_STREAM_EPOCH,
      sequence: 0,
    });
    const connectionId = crypto.randomUUID();
    await connectTestRuntime(seeder.db, identity.runtimeId, {
      localReady: false,
      session: {
        runtimeId: identity.runtimeId,
        connectionId,
        activeConnectionSeq: 0,
      },
    });
    return { ...identity, connectionId, signalId: crypto.randomUUID() };
  }

  async function receipt(
    session: PostgresSession,
    identity: Awaited<ReturnType<typeof prepareExit>>,
  ) {
    setTestDb(session.db);
    try {
      await handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(identity.agentId),
          executionGeneration: identity.executionGeneration,
          spawnIncarnationId: identity.spawnIncarnationId,
          stateSequence: 1,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        }),
        testSignalContext({
          runtimeId: identity.runtimeId,
          connectionId: identity.connectionId,
          signalId: identity.signalId,
        }),
      );
    } finally {
      setTestDb(null);
    }
  }

  async function followup(f: RestartFixture) {
    const rows = await seeder.db
      .select()
      .from(taskEffects)
      .where(eq(taskEffects.taskId, f.scaffold.taskId));
    const effect = rows.find(
      (row) =>
        row.effectKind === "db_repair" &&
        String((row.payload as { repairKey?: string }).repairKey).startsWith("runtime_agent_exit:"),
    );
    if (!effect) throw new Error("exit follow-up missing");
    expect(effect.payload).toMatchObject({ validatorLossCaptured: true });
    await runEffectSweep(seeder.db, { effectIds: [effect.id], limit: 1 });
    const eventId = parseRuntimeAgentExitRepairKey(
      (effect.payload as { repairKey: string }).repairKey,
    );
    if (!eventId) throw new Error("bad exit followup key");
    await runRuntimeAgentExitFollowup(seeder.db, eventId, String(f.validatorId));
  }

  it.each(["retirement", "exit"] as const)(
    "does not settle a successor pass admitted after %s and Start",
    async (loss) => {
      const f = await fixture();
      const identity = await prepareExit(f);
      const owner = await env.session("loss owner");
      const starter = await env.session("successor start");
      const writer = await env.session("successor admission");
      const passB = ulid();
      const held: DeferredPostCommitWork[] = [];
      try {
        if (loss === "retirement") await retire(owner, f);
        else await receipt(owner, identity);
        // Hold Start's postcommit dispatch, not its owner transaction. Runtime
        // connectivity alone cannot prevent a new incarnation being installed.
        await deferredPostCommitWork.run(held, () => start(starter, f));
        expect(held.map(({ label }) => label)).toContain("browser agent respawn");
        await assertSessionConnectionFree(starter);
        await admitPass(writer, f, passB);
        expect(
          (await seeder.db.select().from(agents).where(eq(agents.id, f.validatorId)))[0],
        ).toMatchObject({
          runtimeId: identity.runtimeId,
          executionGeneration: identity.executionGeneration,
          turnIncarnationId: identity.spawnIncarnationId,
          pid: null,
        });
        if (loss === "retirement") {
          await receipt(owner, identity);
          expect(await capturedIds(f, "validator_restart_loss:retire:")).toEqual([f.passA]);
          const exits = await env.readCommitted<{ id: string }>(
            "SELECT id FROM task_effects WHERE task_id = $1 AND starts_with(origin_key, 'validator_restart_loss:exit:')",
            [f.scaffold.taskId],
          );
          expect(exits).toEqual([]);
        } else {
          expect(await capturedIds(f, "validator_restart_loss:exit:")).toEqual([f.passA]);
          const captureRows = async () =>
            (
              await seeder.db
                .select()
                .from(taskEffects)
                .where(eq(taskEffects.taskId, f.scaffold.taskId))
            )
              .filter((row) => row.originKey.startsWith("validator_restart_loss:exit:"))
              .map(({ id, payload }) => ({ id, payload }));
          const before = await captureRows();
          await receipt(owner, identity);
          expect(await captureRows()).toEqual(before);
        }
        await followup(f);
        const after = await statuses(f.passA, passB);
        expect(after[f.passA]).not.toBe("running");
        expect(after[passB]).toBe("running");
      } finally {
        try {
          for (const work of held) await work.run(starter.db);
          await flushBackgroundWork();
        } finally {
          await Promise.all([owner.end(), starter.end(), writer.end()]);
        }
      }
    },
  );

  it.each(["retirement", "exit"] as const)(
    "%s serializes with pass admission in either commit order",
    async (loss) => {
      for (const lossFirst of [true, false]) {
        const f = await fixture();
        const identity = await prepareExit(f);
        const holder = await env.session("ordering holder");
        const owner = await env.session("loss writer");
        const writer = await env.session("pass writer");
        const passB = ulid();
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.scaffold.taskId]);
        const lose = () => (loss === "retirement" ? retire(owner, f) : receipt(owner, identity));
        let losing: Promise<void>;
        let admitting: Promise<void>;
        if (lossFirst) {
          losing = lose();
          await env.waitUntilBlocked(owner, { operation: losing });
          admitting = admitPass(writer, f, passB);
          await env.waitUntilBlocked(writer, { operation: admitting });
        } else {
          admitting = admitPass(writer, f, passB);
          await env.waitUntilBlocked(writer, { operation: admitting });
          losing = lose();
          await env.waitUntilBlocked(owner, { operation: losing });
        }
        await holder.query("COMMIT");
        await Promise.all([losing, admitting]);
        const prefix = `validator_restart_loss:${loss === "retirement" ? "retire" : "exit"}:`;
        expect(await capturedIds(f, prefix)).toEqual(
          (lossFirst ? [f.passA] : [f.passA, passB]).sort(),
        );
        await settleRepair(f, prefix);
        const after = await statuses(f.passA, passB);
        expect(after[f.passA]).not.toBe("running");
        if (lossFirst) expect(after[passB]).toBe("running");
        else expect(after[passB]).not.toBe("running");
        await Promise.all([holder.end(), owner.end(), writer.end()]);
      }
    },
  );
});
