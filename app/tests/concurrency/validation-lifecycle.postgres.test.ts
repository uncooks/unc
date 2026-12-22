/**
 * Real PostgreSQL proofs for validation-round admission and settlement. Each
 * contender owns a backend. `waitUntilBlocked` pins every claimed lock wait,
 * and all final assertions read through a connection outside those writers.
 */
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { setTestDb } from "@/server/db/client";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import * as taskBatchLocks from "@/server/task-state/task-batch-locks";
import {
  agents,
  pendingAgentInputs,
  projects,
  runtimes,
  taskEffects,
  tasks,
  todos,
  validations,
} from "@/server/db/schema";
import {
  dispatchPendingInputsForAgent,
  drainPendingInputsForRuntime,
  requestPendingInputDrain,
} from "@/server/engine/delivery";
import {
  drainLanesIdleForTests,
  parkedDrainJobsForTests,
  releasePendingInputReservation,
  reservePendingInputForOwner,
  type PendingInputReservation,
  resetDrainLanesForTests,
} from "@/server/engine/pending-input-drain-lanes";
import { CommandAckTimeoutError } from "@/server/runtime/command-errors";
import { flushBackgroundWork } from "@/server/engine/background";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { reportFinding } from "@/server/engine/findings";
import { mcpSubmitPlan } from "@/server/engine/plan";
import {
  openRound,
  promoteDeferredValidationPasses,
  ValidationRoundRefusalError,
  type OpenValidationRoundInput,
} from "@/server/engine/validation-rounds";
import { maybeRecycleValidator } from "@/server/engine/validator-session-lifecycle";
import { requestPlanValidationLifecycle } from "@/server/engine/plan-validation";
import { completeValidationPass } from "@/server/engine/validation";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { runtimeSocketOnAnotherReplica } from "@/server/runtime/connection";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  buildMcpSession,
  createValidatorTopology,
  preparedValidatorFor,
  scaffoldTask,
  updateTaskPolicy,
  type ScaffoldResult,
  type ValidatorTopology,
} from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  instrumentPostgresPool,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { acceptRuntimeCommand, runSendBoundary } from "../helpers/runtime-command-mocks";
import { waitFor } from "../helpers/assert";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { withTaskExecutionPolicy } from "@/lib/task-policy";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, {
    runtimeSocketOnAnotherReplica: vi.fn(() => false),
  });
});

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand: accept, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(accept) };
});

interface PlanRoundFixture {
  scaffold: ScaffoldResult;
  topology: ValidatorTopology;
  planId: string;
  input: OpenValidationRoundInput;
}

function expectFulfilled<T>(
  result: PromiseSettledResult<T>,
): asserts result is PromiseFulfilledResult<T> {
  if (result.status === "rejected") throw result.reason;
}

describePostgres("validation rounds under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let taskNumber = 2800;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "validation_rounds", schema: { kind: "app" } });
    seeder = await env.session("validation round seeder");
    setTestDb(seeder.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    vi.mocked(runtimeSocketOnAnotherReplica).mockReturnValue(false);
    resetDrainLanesForTests();
  });

  async function planRoundFixture(passCount: number): Promise<PlanRoundFixture> {
    taskNumber += 1;
    const scaffold = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskNumber,
      taskSlug: `round-race-${String(taskNumber)}`,
      taskStatus: "planning",
      coordinatorState: "idle",
      requirePlanApproval: true,
    });
    const topology = await createValidatorTopology(seeder.db, scaffold, {
      freezeExecution: true,
      count: passCount,
      state: "working",
    });
    const submitted = await mcpSubmitPlan(
      seeder.db,
      buildMcpSession(scaffold, "coordinator", { requirePlanApproval: true }),
      "Plan under concurrent validation",
      { commandId: `submit-plan-${ulid()}`, currentPlanId: null },
    );
    return {
      scaffold,
      topology,
      planId: submitted.planId,
      input: {
        target: { kind: "plan", taskId: scaffold.taskId, planId: submitted.planId },
        requester: {
          kind: "coordinator",
          validatorOwnerTaskId: scaffold.taskId,
          requestedByAgentId: scaffold.coordinator.id,
          requesterTaskId: scaffold.taskId,
        },
        passes: topology.validators.map((validator, index) => ({
          roleSlug: validator.roleName,
          assignment: `Validate pass ${String(index + 1)}`,
          purpose: "fresh",
        })),
      },
    };
  }

  it("admits one of two concurrent rounds and refuses the loser by name", async () => {
    const fixture = await planRoundFixture(2);
    const [firstPass, secondPass] = fixture.input.passes;
    if (!firstPass || !secondPass) throw new Error("expected two validator passes");
    const holder = await env.session("round admission holder");
    const first = await env.session("round admission first");
    const second = await env.session("round admission second");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [fixture.scaffold.taskId]);
    const firstOpen = openRound(first.db, {
      ...fixture.input,
      passes: [firstPass],
      commandId: `round-first-${ulid()}`,
    });
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const secondOpen = openRound(second.db, {
      ...fixture.input,
      passes: [secondPass],
      commandId: `round-second-${ulid()}`,
    });
    expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
    await holder.query("COMMIT");

    const results = await Promise.allSettled([firstOpen, secondOpen]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const loser = results.find((result) => result.status === "rejected");
    if (loser?.status !== "rejected") throw new Error("expected one refused round");
    expect(loser.reason).toBeInstanceOf(ValidationRoundRefusalError);
    expect(String(loser.reason)).toMatch(/validation round '[^']+' is already running/);

    const rows = await env.readCommitted<{ rounds: string; passes: string; starts: string }>(
      `SELECT
         (SELECT count(*)::text FROM validation_rounds WHERE task_id = $1) AS rounds,
         (SELECT count(*)::text FROM validations WHERE task_id = $1) AS passes,
         (SELECT count(*)::text FROM events
           WHERE task_id = $1 AND event_type = 'PlanValidationStarted') AS starts`,
      [fixture.scaffold.taskId],
    );
    expect(rows[0]).toEqual({ rounds: "1", passes: "1", starts: "1" });
  });

  it("defers a round admitted behind a committed recycle arming, then binds it once", async () => {
    const fixture = await planRoundFixture(1);
    const validator = fixture.topology.validators[0];
    if (!validator) throw new Error("expected one validator");
    const runtimeId = ulid();
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.scaffold.accountId,
      name: `recycle runtime ${runtimeId}`,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
    });
    // The shape `maybeRecycleValidator` arms on: a live incarnation, a completed
    // todo past the anchor, and no open work.
    await seeder.db
      .update(projects)
      .set({ validatorMaxTodos: 0 })
      .where(eq(projects.id, fixture.scaffold.projectId));
    await seeder.db
      .update(agents)
      .set({
        runtimeId,
        turnIncarnationId: crypto.randomUUID(),
        pid: 4321,
        executionGeneration: 5,
      })
      .where(eq(agents.id, validator.agent.id));
    await seeder.db.insert(todos).values({
      id: ulid(),
      taskId: fixture.scaffold.taskId,
      seq: 900,
      content: "validator work already finished",
      kind: "assignment",
      targetType: "agent",
      targetAgentId: validator.agent.id,
      completed: true,
      completedAt: new Date(),
    });

    const holder = await env.session("recycle arming holder");
    const recycler = await env.session("recycle arming");
    const admitter = await env.session("recycle admission");

    // The arming waits for the validator row like any other writer, and the
    // admission that follows must read what it committed there.
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [validator.agent.id]);
    const arming = maybeRecycleValidator(recycler.db, String(validator.agent.id));
    expect(await env.waitUntilBlocked(recycler)).toContain(holder.pid);
    await holder.query("COMMIT");
    await arming;
    const [armed] = await seeder.db.select().from(agents).where(eq(agents.id, validator.agent.id));
    expect(armed?.validatorRecycleToken).not.toBeNull();
    expect(armed?.validatorRecycleStopConfirmedAt).toBeNull();

    const opened = await openRound(admitter.db, {
      ...fixture.input,
      commandId: `recycle-round-${ulid()}`,
    });
    const passId = opened.validations[0]?.validationId;
    if (!passId) throw new Error("admission produced no pass");
    expect(opened.armedSpawns).toHaveLength(0);

    const deferred = await env.readCommitted<{
      status: string;
      generation: string;
      reserved: string | null;
      inputs: string;
      round_status: string;
    }>(
      `SELECT v.status,
              v.validator_execution_generation::text AS generation,
              v.reserved_runtime_id AS reserved,
              (SELECT count(*)::text FROM pending_agent_inputs i
                WHERE i.notification_id = 'validation:' || v.id || ':assignment') AS inputs,
              r.status AS round_status
         FROM validations v JOIN validation_rounds r ON r.id = v.round_id
        WHERE v.id = $1`,
      [passId],
    );
    expect(deferred[0]).toEqual({
      status: "queued",
      generation: "0",
      reserved: null,
      inputs: "0",
      round_status: "running",
    });

    // The stop confirms: generation past the doomed incarnation, row terminal.
    await seeder.db
      .update(agents)
      .set({
        executionGeneration: 6,
        validatorRecycleStopConfirmedAt: new Date(),
        state: "unknown",
        pid: null,
      })
      .where(eq(agents.id, validator.agent.id));

    // Two promoters, one assignment: the confirmation hook and the tick sweep
    // both run this, and the pass carries a single durable input either way.
    const first = await env.session("recycle promotion first");
    const second = await env.session("recycle promotion second");
    const promotions = await Promise.all([
      promoteDeferredValidationPasses(first.db, validator.agent.id),
      promoteDeferredValidationPasses(second.db, validator.agent.id),
    ]);
    expect(promotions.flatMap((promotion) => promotion.promoted)).toEqual([passId]);

    const promoted = await env.readCommitted<{
      status: string;
      generation: string;
      inputs: string;
    }>(
      `SELECT v.status,
              v.validator_execution_generation::text AS generation,
              (SELECT count(*)::text FROM pending_agent_inputs i
                WHERE i.notification_id = 'validation:' || v.id || ':assignment') AS inputs
         FROM validations v WHERE v.id = $1`,
      [passId],
    );
    expect(promoted[0]).toEqual({
      status: "running",
      generation: "6",
      inputs: "1",
    });
    await Promise.all([holder.end(), recycler.end(), admitter.end(), first.end(), second.end()]);
  });

  it("binds a manual request to a fresh instance when its validator is armed while the request waits for the row", async () => {
    const fixture = await planRoundFixture(1);
    const validator = fixture.topology.validators[0];
    if (!validator) throw new Error("expected one validator");
    // An idle runtime is placeable: the minted instance's assignment wakes it.
    const runtimeId = ulid();
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.scaffold.accountId,
      name: `manual request runtime ${runtimeId}`,
      apiKeyHash: "0".repeat(64),
      status: "idle",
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
    await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.scaffold.taskId));
    const [coordinator] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.scaffold.coordinator.id));
    const [task] = await seeder.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, fixture.scaffold.taskId));
    if (!coordinator || !task) throw new Error("missing request fixture");

    const holder = await env.session("manual request holder");
    const armer = await env.session("manual request arming");
    const requester = await env.session("manual request");

    // Prepared before anything arms, exactly what `requestValidation` hands
    // the lifecycle writer.
    const [snapshot] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, validator.agent.id));
    if (!snapshot) throw new Error("missing validator row");
    const prepared = await preparedValidatorFor(seeder.db, snapshot);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [validator.agent.id]);
    const arming = armer.query("BEGIN").then(() =>
      armer.query(
        `UPDATE agents SET validator_recycle_token = $2,
                             validator_recycle_stop_confirmed_at = NULL
            WHERE id = $1`,
        [validator.agent.id, `validator:${String(validator.agent.id)}:recycle:manual`],
      ),
    );
    expect(await env.waitUntilBlocked(armer)).toContain(holder.pid);
    const request = requestPlanValidationLifecycle(requester.db, {
      task,
      prepared,
      coordinator,
      automatic: false,
      commandId: `manual-plan-request-${ulid()}`,
      ingress: "mcp_agent",
      assignmentContent: "Review the plan",
    });
    expect(await env.waitUntilBlocked(requester)).not.toHaveLength(0);
    await holder.query("COMMIT");
    await arming;
    await armer.query("COMMIT");

    await expect(request).resolves.toMatchObject({ deduped: false });
    const rows = await env.readCommitted<{ validator: string; wire: string }>(
      `SELECT v.validator_agent_id::text AS validator, a.wire_name AS wire
         FROM validations v JOIN agents a ON a.id = v.validator_agent_id
        WHERE v.task_id = $1`,
      [fixture.scaffold.taskId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.validator).not.toBe(String(validator.agent.id));
    expect(rows[0]?.wire).toMatch(/_2$/);
    await Promise.all([holder.end(), armer.end(), requester.end()]);
  });

  it.each([
    "task",
    "root collab",
    "task state",
    "goal",
    "goal state",
    "goalie",
    "child",
    "child state",
  ] as const)(
    "yields to a task-first writer instead of waiting for the row it holds: %s",
    async (held) => {
      const fixture = await planRoundFixture(1);
      const validator = fixture.topology.validators[0];
      if (!validator) throw new Error("expected one validator");
      await seeder.db
        .update(agents)
        .set({
          validatorRecycleToken: `validator:${String(validator.agent.id)}:recycle:deadlock`,
          validatorRecycleStopConfirmedAt: null,
        })
        .where(eq(agents.id, validator.agent.id));
      const opened = await openRound(seeder.db, {
        ...fixture.input,
        commandId: `deadlock-round-${ulid()}`,
      });
      const passId = opened.validations[0]?.validationId;
      if (!passId) throw new Error("admission produced no pass");
      expect(opened.armedSpawns).toHaveLength(0);
      await seeder.db
        .update(agents)
        .set({
          executionGeneration: validator.agent.executionGeneration + 1,
          validatorRecycleStopConfirmedAt: new Date(),
          state: "unknown",
          pid: null,
        })
        .where(eq(agents.id, validator.agent.id));

      let goalId: string | undefined;
      let goalieId: number | undefined;
      if (held === "root collab") {
        await updateTaskPolicy(seeder.db, fixture.scaffold.taskId, {
          kind: "collab",
          requirePlanApproval: true,
        });
      } else if (held !== "task" && held !== "task state") {
        goalId = ulid();
        await createTaskWithLifecycle(seeder.db, {
          task: withTaskExecutionPolicy({
            id: goalId,
            projectId: fixture.scaffold.projectId,
            number: fixture.scaffold.taskNumber + 100_000,
            slug: `p-${goalId}`,
            title: "Deferred validator parent",
            content: "",
            kind: "goal",
            workflowId: fixture.scaffold.workflowId,
            createdBy: fixture.scaffold.userId,
            deliveryCode: "required",
            resultRequirement: "required",
          }),
          commandId: `promotion-parent:${goalId}`,
          ingress: "scheduler",
          receipt: { scope: "task", scopeId: goalId },
        });
        const [goalie] = await seeder.db
          .insert(agents)
          .values({
            taskId: goalId,
            roleId: fixture.scaffold.coordinatorRoleId,
            wireName: "coordinator",
            state: "unknown",
            worktreePath: "",
            branchName: "",
            agentConfig: { type: "claude", model: "sonnet" },
          })
          .returning({ id: agents.id });
        if (!goalie) throw new Error("promotion parent goalie missing");
        goalieId = goalie.id;
        await seeder.db
          .update(tasks)
          .set({ goalTaskId: goalId, parentTaskId: goalId, relatedTaskId: goalId })
          .where(eq(tasks.id, fixture.scaffold.taskId));
      }
      const { runtimeId } = await createTestRuntime(seeder.db, {
        accountId: fixture.scaffold.accountId,
      });
      await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, fixture.scaffold.taskId));
      const holder = await env.session(`deferred promotion ${held} holder`);
      const promoter = await env.session(`deferred promotion ${held}`);
      const batch = held === "task" || held === "child";
      const rootCollab = held === "root collab";
      const lock = batch
        ? vi.spyOn(taskBatchLocks, "lockTaskBatch")
        : rootCollab
          ? vi.spyOn(taskBatchLocks, "lockRootCollabTaskRows")
          : undefined;
      const observed = lock && instrumentPostgresPool(promoter.db.$client);
      observed?.start();
      const operations: Promise<void>[] = [];
      const promote = () => {
        const operation = promoteDeferredValidationPasses(promoter.db, validator.agent.id);
        operations.push(
          operation.then(
            () => undefined,
            () => undefined,
          ),
        );
        return operation;
      };
      let holderOpen = false;
      try {
        await holder.query("BEGIN");
        holderOpen = true;
        const heldTaskId =
          held === "goal" || held === "goal state" ? goalId : fixture.scaffold.taskId;
        if (!heldTaskId) throw new Error("held promotion task missing");
        if (held === "goalie") {
          if (goalieId === undefined) throw new Error("held goalie missing");
          await holder.query("SELECT id FROM agents WHERE id=$1 FOR UPDATE", [goalieId]);
        } else if (held === "task state" || held === "child state" || held === "goal state") {
          await holder.query("SELECT task_id FROM task_states WHERE task_id=$1 FOR UPDATE", [
            heldTaskId,
          ]);
        } else {
          await holder.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [heldTaskId]);
        }
        const skipped = promote();
        // Completion while the holder stays open proves a yield, not an initial idle backend.
        await waitFor(async () => (await settleState(skipped)) !== "pending", {
          message: `deferred promotion did not yield to held ${held}`,
        });
        expect(await skipped).toEqual({ promoted: [], settled: [] });
        await env.assertNotBlocked(promoter);
        if (observed) {
          const refusals = lock.mock.settledResults.filter((result) => result.type === "rejected");
          expect(refusals).toHaveLength(1);
          expect(refusals[0]?.value).toBeInstanceOf(RowLockBusyError);
          expect(refusals[0]?.value).toMatchObject({
            code: "55P03",
            site: rootCollab ? "root collab task rows" : "task batch",
          });
          const probes = observed.queries.filter(
            (q) => q.sql.includes('from "tasks"') && /skip locked/i.test(q.sql),
          );
          expect(probes).toHaveLength(1);
          expect(probes[0]?.rowCount).toBe(held === "child" ? 1 : 0);
          expect(
            observed.queries.some(
              (q) =>
                q.kind === "rollback" &&
                q.transaction === probes[0]?.transaction &&
                q.completedAt !== undefined,
            ),
          ).toBe(true);
          expect(observed.queries.filter((q) => q.errorCode !== undefined)).toEqual([]);
        }
        const deferred = await env.readCommitted<{
          status: string;
          generation: string;
          inputs: string;
          spawns: string;
        }>(
          `SELECT v.status, v.validator_execution_generation::text AS generation,
            (SELECT count(*)::text FROM pending_agent_inputs i
              WHERE i.notification_id='validation:' || v.id || ':assignment') AS inputs,
            (SELECT count(*)::text FROM task_effects e WHERE e.agent_id=$2
              AND e.effect_kind IN ('agent_spawn_request','runtime_spawn','runtime_wake','db_repair')) AS spawns
           FROM validations v WHERE v.id=$1`,
          [passId, String(validator.agent.id)],
        );
        expect(deferred).toEqual([
          {
            status: "queued",
            generation: String(validator.agent.executionGeneration),
            inputs: "0",
            spawns: "0",
          },
        ]);
        expect(
          vi
            .mocked(sendRuntimeCommand)
            .mock.calls.filter(
              ([, command]) => command.type === "SpawnAgent" || command.type === "SendInput",
            ),
        ).toHaveLength(0);
        // NOWAIT probes prove rollback released runtime, goal/state/goalie and earlier task locks.
        await holder.query("SELECT id FROM runtimes WHERE id=$1 FOR NO KEY UPDATE NOWAIT", [
          runtimeId,
        ]);
        const taskIds = [fixture.scaffold.taskId, goalId ?? fixture.scaffold.taskId];
        await holder.query(
          "SELECT id FROM tasks WHERE id IN ($1,$2) ORDER BY CASE WHEN kind='goal' THEN 0 ELSE 1 END,id FOR NO KEY UPDATE NOWAIT",
          taskIds,
        );
        await holder.query(
          "SELECT task_id FROM task_states WHERE task_id IN ($1,$2) ORDER BY task_id FOR UPDATE NOWAIT",
          taskIds,
        );
        await holder.query(
          "SELECT id FROM agents WHERE id IN ($1,$2) ORDER BY id FOR UPDATE NOWAIT",
          [validator.agent.id, goalieId ?? validator.agent.id],
        );
        await holder.query("COMMIT");
        holderOpen = false;
        expect((await promote()).promoted).toEqual([passId]);
        expect(await promote()).toEqual({ promoted: [], settled: [] });
        const rows = await env.readCommitted<{
          status: string;
          generation: string;
          inputs: string;
        }>(
          `SELECT v.status,
            v.validator_execution_generation::text AS generation,
            (SELECT count(*)::text FROM pending_agent_inputs i
              WHERE i.notification_id='validation:' || v.id || ':assignment') AS inputs
           FROM validations v WHERE v.id=$1`,
          [passId],
        );
        expect(rows).toEqual([
          {
            status: "running",
            generation: String(validator.agent.executionGeneration + 1),
            inputs: "1",
          },
        ]);
      } finally {
        if (holderOpen) await holder.query("ROLLBACK");
        await Promise.all(operations);
        await flushBackgroundWork();
        lock?.mockRestore();
        observed?.restore();
        await Promise.all([holder.end(), promoter.end()]);
      }
    },
  );

  it("serializes two last completions into one settlement, delivery, and target transition", async () => {
    const fixture = await planRoundFixture(2);
    const opened = await openRound(seeder.db, {
      ...fixture.input,
      commandId: `two-pass-round-${ulid()}`,
    });
    const holder = await env.session("round settlement holder");
    const first = await env.session("round settlement first");
    const second = await env.session("round settlement second");
    const firstCommitted = barrier();
    const releaseFirstDelivery = barrier();
    const firstPass = opened.validations[0];
    const secondPass = opened.validations[1];
    if (firstPass?.status !== "running" || secondPass?.status !== "running")
      throw new Error("expected two validation passes");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM validation_rounds WHERE id = $1 FOR UPDATE", [
      opened.roundId,
    ]);
    const firstCompletion = completeValidationPass(
      first.db,
      {
        validationId: firstPass.validationId,
        todoId: firstPass.todoId,
        summary: "First validator found no issues",
        senderAgentId: firstPass.validatorAgentId,
        senderWire: fixture.topology.validators[0]?.agent.wireName ?? "missing-first",
        commandId: `complete-first-${ulid()}`,
      },
      {
        afterCommitBeforeDelivery: async () => {
          firstCommitted.release();
          await releaseFirstDelivery.wait;
        },
      },
    );
    expect(await env.waitUntilBlocked(first)).toContain(holder.pid);
    const secondCompletion = completeValidationPass(second.db, {
      validationId: secondPass.validationId,
      todoId: secondPass.todoId,
      summary: "Second validator found no issues",
      senderAgentId: secondPass.validatorAgentId,
      senderWire: fixture.topology.validators[1]?.agent.wireName ?? "missing-second",
      commandId: `complete-second-${ulid()}`,
    });
    expect(await env.waitUntilBlocked(second)).not.toHaveLength(0);
    await holder.query("COMMIT");

    await firstCommitted.wait;
    expect(await settleState(firstCompletion)).toBe("pending");
    const secondResult = await secondCompletion;
    expect(secondResult).toMatchObject({ roundId: opened.roundId, settled: true });
    releaseFirstDelivery.release();
    const firstResult = await firstCompletion;
    expect(firstResult).toMatchObject({ roundId: opened.roundId, settled: false });

    const rows = await env.readCommitted<{
      status: string;
      terminal_passes: string;
      deliveries: string;
      transitions: string;
    }>(
      `SELECT r.status,
              (SELECT count(*)::text FROM validations v
                WHERE v.round_id = r.id AND v.status = 'completed') AS terminal_passes,
              (SELECT count(*)::text FROM pending_agent_inputs p
                WHERE p.notification_id = 'validation-round:' || r.id || ':settlement') AS deliveries,
              (SELECT count(*)::text FROM events e
                WHERE e.task_id = r.task_id
                  AND e.event_type = 'RoundSettled'
                  AND e.payload->>'roundId' = r.id) AS transitions
         FROM validation_rounds r WHERE r.id = $1`,
      [opened.roundId],
    );
    expect(rows[0]).toEqual({
      status: "settled",
      terminal_passes: "2",
      deliveries: "1",
      transitions: "1",
    });
  });

  it("allocates distinct finding positions while reporters contend on one pass", async () => {
    const fixture = await planRoundFixture(1);
    const opened = await openRound(seeder.db, {
      ...fixture.input,
      commandId: `position-round-${ulid()}`,
    });
    const pass = opened.validations[0];
    if (pass?.status !== "running") throw new Error("expected one validation pass");
    const first = await env.session("finding position first");
    const second = await env.session("finding position second");
    const inserted = barrier();
    const mayCommit = barrier();

    const firstReport = first.db.transaction(async (tx) => {
      const finding = await reportFinding(tx, {
        validationId: pass.validationId,
        callerAgentId: pass.validatorAgentId,
        commandId: `finding-position-first-${ulid()}`,
        severity: "MAJOR",
        title: "First concurrent finding",
      });
      inserted.release();
      await mayCommit.wait;
      return finding;
    });
    await inserted.wait;
    const secondReport = reportFinding(second.db, {
      validationId: pass.validationId,
      callerAgentId: pass.validatorAgentId,
      commandId: `finding-position-second-${ulid()}`,
      severity: "MINOR",
      title: "Second concurrent finding",
    });
    expect(await env.waitUntilBlocked(second)).toContain(first.pid);
    mayCommit.release();

    const results = await Promise.allSettled([firstReport, secondReport]);
    const positions = results.map((result) => {
      expectFulfilled(result);
      return result.value.position;
    });
    expect(positions.sort()).toEqual([0, 1]);
    const rows = await env.readCommitted<{ position: number }>(
      "SELECT position FROM validation_findings WHERE validation_id = $1 ORDER BY position",
      [pass.validationId],
    );
    expect(rows).toEqual([{ position: 0 }, { position: 1 }]);
  });

  it("makes completion wait for an uncommitted finding and delivers the committed row", async () => {
    const fixture = await planRoundFixture(1);
    const opened = await openRound(seeder.db, {
      ...fixture.input,
      commandId: `finding-completion-round-${ulid()}`,
    });
    const pass = opened.validations[0];
    if (pass?.status !== "running") throw new Error("expected one validation pass");
    const reporter = await env.session("uncommitted finding reporter");
    const completer = await env.session("finding completion waiter");
    const inserted = barrier();
    const mayCommit = barrier();

    const report = reporter.db.transaction(async (tx) => {
      const finding = await reportFinding(tx, {
        validationId: pass.validationId,
        callerAgentId: pass.validatorAgentId,
        commandId: `uncommitted-finding-${ulid()}`,
        severity: "MAJOR",
        title: "Finding committed before completion",
      });
      inserted.release();
      await mayCommit.wait;
      return finding;
    });
    await inserted.wait;
    const completion = completeValidationPass(completer.db, {
      validationId: pass.validationId,
      todoId: pass.todoId,
      summary: "Report includes one finding",
      senderAgentId: pass.validatorAgentId,
      senderWire: fixture.topology.validators[0]?.agent.wireName ?? "missing-validator",
      commandId: `complete-after-finding-${ulid()}`,
    });
    expect(await env.waitUntilBlocked(completer)).toContain(reporter.pid);
    mayCommit.release();

    const [, completed] = await Promise.all([report, completion]);
    expect(completed).toMatchObject({ roundId: opened.roundId, settled: true });
    const rows = await env.readCommitted<{
      finding_count: string;
      delivery_payload: string;
    }>(
      `SELECT
         (SELECT count(*)::text FROM validation_findings WHERE validation_id = $1) AS finding_count,
         payload AS delivery_payload
       FROM pending_agent_inputs WHERE notification_id = 'validation-round:' || $2 || ':settlement'`,
      [pass.validationId, opened.roundId],
    );
    expect(rows[0]?.finding_count).toBe("1");
    expect(rows[0]?.delivery_payload).toContain("Finding committed before completion");
  });

  // The runtime kills the process and acks the stop together, so the exit
  // write and the recycle confirmation race on the validator row. The
  // confirmation's CAS must be built from the committed exit, not the row it
  // saw before: a lost CAS settles the stop ambiguous and the armed token
  // refuses every spawn until the stranded sweep's grace runs out.
  it.each([
    ["a task-first exit writer", true],
    ["an agent-only writer", false],
  ] as const)("confirms a recycle stop on the first try against %s", async (_case, taskFirst) => {
    const fixture = await planRoundFixture(1);
    const validator = fixture.topology.validators[0];
    if (!validator) throw new Error("expected one validator");
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: fixture.scaffold.accountId,
      name: `recycle confirm runtime ${ulid()}`,
    });
    await seeder.db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: `test:${runtimeId}`, activeConnectionSeq: 1 })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(seeder.db, runtimeId);
    await seeder.db
      .update(projects)
      .set({ validatorMaxTodos: 0 })
      .where(eq(projects.id, fixture.scaffold.projectId));
    await seeder.db
      .update(agents)
      .set({
        runtimeId,
        turnIncarnationId: crypto.randomUUID(),
        pid: 4321,
        executionGeneration: 5,
      })
      .where(eq(agents.id, validator.agent.id));
    await seeder.db.insert(todos).values({
      id: ulid(),
      taskId: fixture.scaffold.taskId,
      seq: 900,
      content: "validator work already finished",
      kind: "assignment",
      targetType: "agent",
      targetAgentId: validator.agent.id,
      completed: true,
      completedAt: new Date(),
    });
    await maybeRecycleValidator(seeder.db, String(validator.agent.id));
    const [stop] = await seeder.db
      .select()
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.taskId, fixture.scaffold.taskId),
          eq(taskEffects.effectKind, "runtime_stop"),
        ),
      );
    if (!stop) throw new Error("recycle stop was not armed");

    const exit = await env.session("recycle confirm exit writer");
    const sweeper = await env.session("recycle confirm sweeper");
    const exitWritten = barrier();
    // The process exit lands while StopAgent is on the wire: written, not yet
    // committed, when the ACK comes back and the confirmation starts.
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      if (args[1].type !== "StopAgent") return ack;
      await exit.query("BEGIN");
      if (taskFirst) {
        await exit.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [
          fixture.scaffold.taskId,
        ]);
      }
      // Millisecond precision, as every timestamp the app writes from a JS Date.
      await exit.query(
        `UPDATE agents SET state = 'unknown', pid = NULL, stopped_at = date_trunc('milliseconds', clock_timestamp())
            WHERE id = $1`,
        [validator.agent.id],
      );
      exitWritten.release();
      return ack;
    });

    const sweep = runEffectSweep(sweeper.db, { effectIds: [stop.id], limit: 1 });
    const settled = Promise.allSettled([sweep]);
    try {
      await Promise.race([exitWritten.wait, settled]);
      expect(await env.waitUntilBlocked(sweeper, { operation: sweep })).toContain(exit.pid);
    } finally {
      await exit.query("COMMIT");
    }
    const [swept] = await settled;
    if (swept.status === "rejected") throw swept.reason;

    const rows = await env.readCommitted<{
      effect_state: string;
      confirmed: boolean;
      generation: string;
      state: string;
      pid: number | null;
    }>(
      `SELECT e.state AS effect_state,
                a.validator_recycle_stop_confirmed_at IS NOT NULL AS confirmed,
                a.execution_generation::text AS generation,
                a.state,
                a.pid
           FROM task_effects e JOIN agents a ON a.id = $2
          WHERE e.id = $1`,
      [stop.id, validator.agent.id],
    );
    expect(rows[0]).toEqual({
      effect_state: "succeeded",
      confirmed: true,
      generation: "6",
      state: "unknown",
      pid: null,
    });
    await Promise.all([exit.end(), sweeper.end()]);
  });

  /**
   * A live validator with plain rows queued ahead of its plan validation
   * assignment. Plain rows are system notices whose wire text is their payload;
   * every other SendInput is the assignment.
   */
  async function reservedRowFixture() {
    const fixture = await planRoundFixture(1);
    const validator = fixture.topology.validators[0];
    if (!validator) throw new Error("expected one validator");
    const { runtimeId } = await createTestRuntime(seeder.db, {
      accountId: fixture.scaffold.accountId,
      name: `reserved row runtime ${ulid()}`,
    });
    await seeder.db
      .update(runtimes)
      .set({ status: "connected", activeConnectionId: `test:${runtimeId}`, activeConnectionSeq: 1 })
      .where(eq(runtimes.id, runtimeId));
    await connectTestRuntime(seeder.db, runtimeId);
    await seeder.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: crypto.randomUUID(), pid: 4400 })
      .where(eq(agents.id, validator.agent.id));
    const [snapshot] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, validator.agent.id));
    const [coordinator] = await seeder.db
      .select()
      .from(agents)
      .where(eq(agents.id, fixture.scaffold.coordinator.id));
    const [task] = await seeder.db
      .select()
      .from(tasks)
      .where(eq(tasks.id, fixture.scaffold.taskId));
    if (!snapshot || !coordinator || !task) throw new Error("missing reserved row fixture");
    const validatorId = snapshot.id;
    const insertPlain = async (payload: string) => {
      await seeder.db.insert(pendingAgentInputs).values({
        id: ulid(),
        taskId: snapshot.taskId,
        targetAgentId: validatorId,
        kind: "review_notice",
        payload,
      });
    };
    const prepared = await preparedValidatorFor(seeder.db, snapshot);
    const request = (commandId = `reserved-row-request-${ulid()}`) =>
      requestPlanValidationLifecycle(seeder.db, {
        task,
        prepared,
        coordinator,
        automatic: false,
        commandId,
        ingress: "browser",
        renderedRequest: {
          target: { kind: "plan", planId: fixture.planId },
          coordinator: {
            id: coordinator.id,
            executionGeneration: coordinator.executionGeneration,
          },
          validatorRoleId: snapshot.roleId,
        },
        assignmentContent: "Review the plan",
      });
    const assignmentCommitted = async () => {
      const rows = await env.readCommitted<{ id: string }>(
        `SELECT id FROM pending_agent_inputs
          WHERE target_agent_id = $1 AND notification_id LIKE 'validation:%:assignment'`,
        [validatorId],
      );
      return rows.length === 1 ? true : null;
    };
    // The pass status and its assignment row's state.
    const pass = async (validationId: string) =>
      (
        await env.readCommitted<{ status: string; assignment: string }>(
          `SELECT v.status,
                  COALESCE((SELECT CASE WHEN i.dispatch_claimed_at IS NULL
                                        THEN 'unclaimed' ELSE 'claimed' END
                              FROM pending_agent_inputs i
                             WHERE i.notification_id = 'validation:' || v.id || ':assignment'),
                           'removed') AS assignment
             FROM validations v WHERE v.id = $1`,
          [validationId],
        )
      )[0];
    return {
      runtimeId,
      validatorId,
      taskId: snapshot.taskId,
      insertPlain,
      request,
      assignmentCommitted,
      pass,
    };
  }

  const claimOf = async (rowId: string) =>
    (
      await env.readCommitted<{ claimed: boolean }>(
        `SELECT dispatch_claimed_at IS NOT NULL AS claimed FROM pending_agent_inputs WHERE id = $1`,
        [rowId],
      )
    )[0]?.claimed;

  /**
   * SendInput texts in wire order; the plain row `held` waits for `release`
   * before its ACK, and the assignment's single ACK times out when
   * `assignmentTimesOut` is set.
   */
  const ACCEPTED_SEND_INPUT = {
    v: RUNTIME_PROTOCOL_VERSION,
    kind: "commandAck",
    commandId: "send-input",
    accepted: true,
  } as const;

  function scriptSendInputs(opts: { held: string; assignmentTimesOut: boolean }) {
    const sent: string[] = [];
    const heldOnWire = barrier();
    const releaseHeld = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type !== "SendInput") return acceptRuntimeCommand(...args);
      await runSendBoundary(args);
      const plain = command.text.startsWith("plain ");
      sent.push(plain ? command.text : "assignment");

      if (command.text === opts.held) {
        heldOnWire.release();
        await releaseHeld.wait;
      }
      if (!plain && opts.assignmentTimesOut) {
        throw new CommandAckTimeoutError({
          runtimeId: args[0],
          commandId: args[4] ?? "assignment-command",
          commandType: "SendInput",
          dispatchedAt: new Date(),
          timeoutMs: 30_000,
        });
      }
      return ACCEPTED_SEND_INPUT;
    });
    return { sent, heldOnWire, releaseHeld };
  }

  const lanesIdle = () =>
    waitFor(() => (drainLanesIdleForTests() ? true : null), {
      message: "a drain lane never went idle",
    });

  it("sends a reserved assignment from its owner between the held head and later input", async () => {
    const live = await reservedRowFixture();
    const wire = scriptSendInputs({ held: "plain A", assignmentTimesOut: false });
    await live.insertPlain("plain A");
    const background = requestPendingInputDrain(seeder.db, live.validatorId, { kind: "dispatch" });
    await wire.heldOnWire.wait;

    const request = live.request();
    await waitFor(live.assignmentCommitted, { message: "assignment row never committed" });
    await live.insertPlain("plain C");
    await requestPendingInputDrain(seeder.db, live.validatorId, { kind: "dispatch" });
    wire.releaseHeld.release();

    await expect(request).resolves.toMatchObject({ deduped: false });
    await background;
    await lanesIdle();
    expect(wire.sent).toEqual(["plain A", "assignment", "plain C"]);
  });

  it.each(["a background pass", "the runtime drain"] as const)(
    "closes the pass as errored on the assignment's single ACK timeout behind %s",
    async (holder) => {
      const live = await reservedRowFixture();
      const wire = scriptSendInputs({ held: "plain A", assignmentTimesOut: true });
      await live.insertPlain("plain A");
      const holding =
        holder === "a background pass"
          ? requestPendingInputDrain(seeder.db, live.validatorId, { kind: "dispatch" })
          : drainPendingInputsForRuntime(seeder.db, live.runtimeId);
      await wire.heldOnWire.wait;

      const request = live.request();
      await waitFor(live.assignmentCommitted, { message: "assignment row never committed" });
      wire.releaseHeld.release();

      // The request returns at the assignment's frame; the timed-out ACK
      // settles in background work against the claim and the pass.
      const { validationId } = await request;
      await holding;
      await lanesIdle();
      await flushBackgroundWork();
      expect(wire.sent).toEqual(["plain A", "assignment"]);
      // The errored close removes the pass's assignment row with it.
      expect(await live.pass(validationId)).toEqual({ status: "errored", assignment: "removed" });
    },
  );

  it("closes the pass as errored when the owner replica's send of a handed-off assignment times out", async () => {
    const live = await reservedRowFixture();
    const wire = scriptSendInputs({ held: "none", assignmentTimesOut: true });
    // The validator's socket is on another replica: the request hands the
    // assignment off without sending it and returns.
    vi.mocked(runtimeSocketOnAnotherReplica).mockReturnValue(true);
    const { validationId } = await live.request();
    await lanesIdle();
    expect(wire.sent).toEqual([]);
    expect(await live.pass(validationId)).toEqual({ status: "running", assignment: "unclaimed" });

    // The owner replica's scheduler pass sends it; its single ACK times out.
    vi.mocked(runtimeSocketOnAnotherReplica).mockReturnValue(false);
    await drainPendingInputsForRuntime(seeder.db, live.runtimeId);
    await lanesIdle();
    await flushBackgroundWork();
    expect(wire.sent).toEqual(["assignment"]);
    expect(await live.pass(validationId)).toEqual({ status: "errored", assignment: "removed" });
  });

  it("leaves a pass rebound to a later generation running when the earlier assignment send fails", async () => {
    const live = await reservedRowFixture();
    const onWire = barrier();
    const releaseAck = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type !== "SendInput") return acceptRuntimeCommand(...args);
      await runSendBoundary(args);
      onWire.release();
      await releaseAck.wait;
      throw new CommandAckTimeoutError({
        runtimeId: args[0],
        commandId: args[4] ?? "assignment-command",
        commandType: "SendInput",
        dispatchedAt: new Date(),
        timeoutMs: 30_000,
      });
    });
    const { validationId } = await live.request();
    await onWire.wait;

    // A retry replacement rebinds the running pass to the next generation
    // while the first send's ACK is still outstanding.
    await seeder.db
      .update(agents)
      .set({ executionGeneration: sql`${agents.executionGeneration} + 1` })
      .where(eq(agents.id, live.validatorId));
    await seeder.db
      .update(validations)
      .set({ validatorExecutionGeneration: sql`${validations.validatorExecutionGeneration} + 1` })
      .where(eq(validations.id, validationId));

    releaseAck.release();
    await lanesIdle();
    await flushBackgroundWork();
    // The failure belongs to the earlier generation's send.
    expect((await live.pass(validationId))?.status).toBe("running");
  });

  it("never sends a reserved row from a pass that reaches it before its owner", async () => {
    const live = await reservedRowFixture();
    const wire = scriptSendInputs({ held: "none", assignmentTimesOut: true });
    const rowId = `validation:${ulid()}:assignment`;
    let reservation: PendingInputReservation | undefined;
    await seeder.db.transaction(async (tx) => {
      await tx.insert(pendingAgentInputs).values({
        id: rowId,
        taskId: live.taskId,
        targetAgentId: live.validatorId,
        kind: "review_notice",
        payload: "owned B",
      });
      reservation = reservePendingInputForOwner(live.validatorId, rowId);
    });

    // Committed and reserved, its owner not yet asking: a plain pass stops at it.
    await expect(dispatchPendingInputsForAgent(seeder.db, live.validatorId)).resolves.toBe("queue");
    expect(wire.sent).toEqual([]);
    try {
      await expect(
        dispatchPendingInputsForAgent(seeder.db, live.validatorId, {
          throwOnDirectFailure: true,
          ownedRowId: rowId,
        }),
      ).resolves.toBe("sent");
    } finally {
      if (reservation) releasePendingInputReservation(reservation);
    }
    await lanesIdle();
    await flushBackgroundWork();
    expect(wire.sent).toEqual(["assignment"]);
    // The timed-out ACK is ambiguous: the row keeps its claim.
    expect(await claimOf(rowId)).toBe(true);
  });

  it("owners send reserved rows in row order when the later owner asks first", async () => {
    const live = await reservedRowFixture();
    const sent: string[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type !== "SendInput") return acceptRuntimeCommand(...args);
      await runSendBoundary(args);
      sent.push(command.text);
      if (command.text === "owned B")
        throw new CommandAckTimeoutError({
          runtimeId: args[0],
          commandId: args[4] ?? "owned-b-command",
          commandType: "SendInput",
          dispatchedAt: new Date(),
          timeoutMs: 30_000,
        });
      return ACCEPTED_SEND_INPUT;
    });
    const rowA = `owned-a-${ulid()}`;
    const rowB = `owned-b-${ulid()}`;
    const createdAt = Date.now();
    let reservationA: PendingInputReservation | undefined;
    let reservationB: PendingInputReservation | undefined;
    await seeder.db.transaction(async (tx) => {
      await tx.insert(pendingAgentInputs).values(
        [
          { id: rowA, payload: "owned A", createdAt: new Date(createdAt - 1000) },
          { id: rowB, payload: "owned B", createdAt: new Date(createdAt) },
        ].map((row) => ({
          ...row,
          taskId: live.taskId,
          targetAgentId: live.validatorId,
          kind: "review_notice" as const,
        })),
      );
      reservationA = reservePendingInputForOwner(live.validatorId, rowA);
      reservationB = reservePendingInputForOwner(live.validatorId, rowB);
    });
    const fencedB: string[] = [];
    const fenceB = async (dispatch: () => void) => {
      fencedB.push(sent.length === 1 ? "after A" : "out of order");
      dispatch();
      await Promise.resolve();
    };

    // B's owner asks first: its pass meets reserved A and parks.
    const ownerB = dispatchPendingInputsForAgent(seeder.db, live.validatorId, {
      throwOnDirectFailure: true,
      ownedRowId: rowB,
      dispatchFence: fenceB,
      dispatchFenceRowId: rowB,
    }).finally(() => {
      if (reservationB) releasePendingInputReservation(reservationB);
    });
    await waitFor(() => (parkedDrainJobsForTests(live.validatorId) === 1 ? true : null), {
      message: "B's owner never parked behind A",
    });
    expect(sent).toEqual([]);

    const ownerA = dispatchPendingInputsForAgent(seeder.db, live.validatorId, {
      throwOnDirectFailure: true,
      ownedRowId: rowA,
    }).finally(() => {
      if (reservationA) releasePendingInputReservation(reservationA);
    });
    await expect(ownerA).resolves.toBe("sent");
    await expect(ownerB).resolves.toBe("sent");
    expect(sent).toEqual(["owned A", "owned B"]);
    expect(fencedB).toEqual(["after A"]);
    await lanesIdle();
    await flushBackgroundWork();
    // B's timed-out ACK is ambiguous: its row keeps the claim.
    expect(await claimOf(rowB)).toBe(true);
  });

  it("a replayed request leaves the original request's reservation in place", async () => {
    const live = await reservedRowFixture();
    const wire = scriptSendInputs({ held: "plain A", assignmentTimesOut: true });
    await live.insertPlain("plain A");
    const holder = requestPendingInputDrain(seeder.db, live.validatorId, { kind: "dispatch" });
    await wire.heldOnWire.wait;
    const commandId = `replayed-request-${ulid()}`;
    const original = live.request(commandId);
    await waitFor(live.assignmentCommitted, { message: "assignment not committed" });
    await expect(live.request(commandId)).resolves.toMatchObject({ deduped: true });
    wire.releaseHeld.release();
    // The plain pass stops at the still-reserved row; the original's own pass
    // sends it, and its ACK timeout closes the pass in background work.
    const { validationId } = await original;
    await holder;
    await lanesIdle();
    await flushBackgroundWork();
    expect(wire.sent).toEqual(["plain A", "assignment"]);
    expect(await live.pass(validationId)).toEqual({ status: "errored", assignment: "removed" });
  });
});
