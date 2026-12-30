import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- the fake MCP server narrows SDK callback internals at the registration boundary */
/**
 * Closing a goal child cancels its running validation rounds. A goal-requested
 * reviewer lives in the goal, so `cancelRound` arms its recycle stop on the
 * goal task, and the close locks the goal before the child. The child's Canvas
 * advisory lock comes before both: a native Canvas update on the child holds
 * that lock while its MCP fence waits for the goal row, and a coordinator
 * SpawnFailed fails the child inside its receipt transaction. Each case parks
 * one side on a gate row after its first locks and proves the other side queues
 * behind it on the Canvas lock, then checks neither side ended with a
 * PostgreSQL error (40P01 above all) and the stop landed on the goal.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { JsonValue } from "@/lib/json-value";
import { setTestDb, type AppDb } from "@/server/db/client";
import {
  agents,
  resultValidationLinks,
  runtimes,
  taskEffects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import { flushBackgroundWork } from "@/server/engine/background";
import { mcpCreateDocument } from "@/server/engine/documents";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import {
  errText,
  okJson,
  type RunMutationTool,
  type RunRuntimeIoMutationTool,
  type RunTool,
} from "@/server/mcp/register-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { registerDocumentHybridTools } from "@/server/mcp/tools/documents";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { sessionAuthority, type SessionAuthority } from "@/server/runtime/session-authority";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runCanvasSyncDrainLane } from "../helpers/canvas-due-work";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { testSignalContext } from "../helpers/runtime-signal";
import { bindTaskToSlackConversation, seedSlackIntegration } from "../helpers/slack";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import {
  seedValidationRound,
  type SeedValidationRoundTarget,
} from "../helpers/validation-v2-schema";

type Handler = (
  input: Record<string, JsonValue>,
  extra: { requestId: string },
) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>;

function captureServer(): { server: McpServer; handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: object, handler: Handler) {
      handlers.set(name, handler);
      return {};
    },
  } as unknown as McpServer;
  return { server, handlers };
}

const passthroughRunTool: RunTool = async (_name, _input, fn) => okJson((await fn()) as JsonValue);

/** The production fence, with the `withMcpMeta` carrier stripped the way `runTool` strips it. */
function fencedRunner(db: AppDb, session: ResolvedMcpSession): RunMutationTool {
  return async (name, _input, fn, options) => {
    try {
      const value = await withRuntimeMcpMutationFence(db, session, name, fn, options);
      const wire =
        typeof value === "object" && value !== null && "_brand" in value && "data" in value
          ? (value as { data: JsonValue }).data
          : (value as JsonValue);
      return okJson(wire);
    } catch (error) {
      return errText(error instanceof Error ? error.message : "error");
    }
  };
}

const refusingIoRunner: RunRuntimeIoMutationTool = () =>
  Promise.reject(new Error("a native canvas update must not take the runtime-I/O runner"));

function expectNoPgError(result: PromiseSettledResult<unknown>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  // A refusal is an application error. A PostgreSQL code (40P01 above all)
  // would mean the two transactions crossed.
  expect(pgErrorInfo(error)).toEqual({ message: error.message });
}

interface GoalChild {
  s: ScaffoldResult;
  goalTaskId: string;
  validatorId: number;
  runtimeId: string;
  connectionId: string;
  streamEpoch: string;
  spawnIncarnationId: string;
  validatorIncarnationId: string;
  roundId: string;
  passId: string;
  target: SeedValidationRoundTarget;
}

describePostgres("goal reviewer stop on a goal child close", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let actor: PostgresSession;
  let closer: PostgresSession;
  let gate: PostgresSession;
  let taskNumber = 9_880;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "goal_reviewer_cancel", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    actor = await env.session("child writer");
    closer = await env.session("browser close");
    gate = await env.session("row gate");
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await gate.query("ROLLBACK").catch(() => undefined);
    await env.destroy();
  });

  beforeEach(async () => {
    setTestDb(null);
    await gate.query("ROLLBACK").catch(() => undefined);
  });

  /**
   * A goal child whose coordinator runs on a connected runtime, and a running
   * round on it reviewed by a live validator living in the goal on that same
   * runtime. A Plan round leaves the child planning; a Result round leaves it in
   * assess under its submitted Result.
   */
  async function seedGoalChild(options: {
    slack: boolean;
    review?: "plan" | "result";
  }): Promise<GoalChild> {
    const review = options.review ?? "plan";
    taskNumber += 2;
    const s = await scaffoldTask(seeder.db, {
      withWorker: false,
      taskStatus: "planning",
      coordinatorState: "working",
      taskNumber,
      taskSlug: `goal-reviewer-child-${String(taskNumber)}`,
    });
    await seeder.db
      .update(taskStates)
      .set(review === "plan" ? { phase: "plan", planGate: "authoring" } : { phase: "execute" })
      .where(eq(taskStates.taskId, s.taskId));
    if (options.slack) {
      const integration = await seedSlackIntegration(seeder.db, s, {
        integration: { externalWorkspaceId: `T_GOAL_REVIEWER_${String(taskNumber)}` },
      });
      await bindTaskToSlackConversation(seeder.db, s, integration.binding);
    }

    const goalTaskId = ulid();
    await createTaskWithLifecycle(seeder.db, {
      task: withTaskExecutionPolicy({
        id: goalTaskId,
        projectId: s.projectId,
        number: taskNumber + 1,
        slug: `goal-reviewer-goal-${String(taskNumber)}`,
        title: "Goal",
        content: "Goal",
        workflowId: s.workflowId,
        createdBy: s.userId,
        kind: "goal",
        deliveryCode: "not_required",
        resultRequirement: "required",
      }),
      commandId: ulid(),
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: goalTaskId },
    });
    await updateTaskPolicy(seeder.db, s.taskId, { goalTaskId });
    const [goalie] = await seeder.db
      .insert(agents)
      .values({
        taskId: goalTaskId,
        roleId: s.coordinatorRoleId,
        state: "idle",
        agentConfig: { type: "claude", model: "sonnet" },
        worktreePath: `/tmp/${goalTaskId}`,
        branchName: `goal-${goalTaskId}`,
        wireName: "coordinator",
        executionGeneration: 0,
      })
      .returning({ id: agents.id });
    if (!goalie) throw new Error("goalie insert failed");

    const runtimeId = `runtime-${crypto.randomUUID()}`;
    const connectionId = crypto.randomUUID();
    const streamEpoch = crypto.randomUUID();
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      activeConnectionId: connectionId,
      activeConnectionSeq: 1,
      lastUsageProbeAt: new Date(),
    });
    await setRuntimeStateStream(seeder.db, runtimeId, { epoch: streamEpoch, sequence: 0 });
    await seedRuntimeAuthorityGates(seeder.db);
    const spawnIncarnationId = crypto.randomUUID();
    await seeder.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
    await seeder.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: spawnIncarnationId, turnEpoch: 1 })
      .where(eq(agents.id, s.coordinator.id));
    await seedAgentLifecycleProjection(seeder.db, s.coordinator.id);

    const topology = await createValidatorTopology(
      seeder.db,
      { ...s, taskId: goalTaskId },
      { count: 1, runtimeIds: [runtimeId], executionGenerations: [0], state: "working" },
    );
    const validator = topology.validators[0];
    if (!validator) throw new Error("missing goal reviewer");
    const validatorIncarnationId = crypto.randomUUID();
    await seeder.db
      .update(agents)
      .set({ turnIncarnationId: validatorIncarnationId, pid: 4242 })
      .where(eq(agents.id, validator.agent.id));

    let target: SeedValidationRoundTarget;
    if (review === "plan") {
      const planId = ulid();
      await installExactCurrentPlanSnapshot(seeder.db, {
        planId,
        taskId: s.taskId,
        content: "Phase 1",
      });
      target = { targetKind: "plan", planId };
    } else {
      const result = await seedSubmittedResultV2(seeder.db, s.taskId);
      target = { targetKind: "result", resultId: result.resultId, attemptId: result.attemptId };
    }
    const round = await seedValidationRound(seeder.db, s, {
      target,
      passes: [
        {
          kind: review,
          status: "running",
          requestedRoleId: validator.roleId,
          requestedRoleSlug: "goal-reviewer",
          purpose: "fresh",
          isReverification: false,
          requesterKind: "goalie",
          requesterTaskId: goalTaskId,
          requestedByAgentId: goalie.id,
          validatorAgentId: validator.agent.id,
          validatorExecutionGeneration: 0,
        },
      ],
    });
    return {
      s,
      goalTaskId,
      validatorId: validator.agent.id,
      runtimeId,
      connectionId,
      streamEpoch,
      spawnIncarnationId,
      validatorIncarnationId,
      roundId: round.roundId,
      passId: round.passes[0]?.id ?? "",
      target,
    };
  }

  async function browserClose(seeded: GoalChild) {
    const state = await resolveTaskState(closer.db, seeded.s.taskId);
    if (state === null) throw new Error("child state missing");
    return () =>
      claimTaskCloseTransition(closer.db, seeded.s.taskId, {
        status: "cancelled",
        cause: "user",
        commandId: `cancel-child-${ulid()}`,
        ingress: "browser",
        expectedRevision: state.revision,
      });
  }

  async function holdGate(sql: string, id: string): Promise<void> {
    await gate.query("BEGIN");
    await gate.query(sql, [id]);
  }

  /** The child closed, its round cancelled, and the reviewer's stop armed on the goal. */
  async function expectGoalOwnedStop(seeded: GoalChild): Promise<void> {
    const [child] = await env.readCommitted<{ phase: string }>(
      "SELECT phase FROM task_states WHERE task_id = $1",
      [seeded.s.taskId],
    );
    expect(child?.phase).toBe("closed");
    const [round] = await env.readCommitted<{ status: string }>(
      "SELECT status FROM validation_rounds WHERE task_id = $1",
      [seeded.s.taskId],
    );
    expect(round?.status).toBe("cancelled");
    const stops = await seeder.db
      .select({ taskId: taskEffects.taskId, payload: taskEffects.payload })
      .from(taskEffects)
      .where(
        and(
          eq(taskEffects.effectKind, "runtime_stop"),
          eq(taskEffects.agentId, String(seeded.validatorId)),
        ),
      );
    expect(stops).toHaveLength(1);
    expect(stops[0]?.taskId).toBe(seeded.goalTaskId);
    expect(stops[0]?.payload).toMatchObject({
      validatorRecycleToken: `validator:${String(seeded.validatorId)}:recycle:0`,
    });
  }

  /** The coordinator's SpawnFailed receipt, run through `session`'s connection. */
  function spawnFailed(
    seeded: GoalChild,
    options: { session?: PostgresSession; authority?: SessionAuthority } = {},
  ) {
    setTestDb((options.session ?? actor).db);
    const signalId = crypto.randomUUID();
    return handleRuntimeSignal(
      {
        type: "SpawnFailed",
        streamEpoch: seeded.streamEpoch,
        stateSequence: 1,
        agentId: String(seeded.s.coordinator.id),
        executionGeneration: 0,
        spawnIncarnationId: seeded.spawnIncarnationId,
        error: "coordinator could not start",
      },
      testSignalContext({
        runtimeId: seeded.runtimeId,
        connectionId: seeded.connectionId,
        signalId,
        sessionAuthority:
          options.authority ?? sessionAuthority(seeded.runtimeId, seeded.connectionId, 1),
        isSessionAuthoritative: () => true,
      }),
    );
  }

  /** Server-side deadlocks so far in this database, including ones a retry hid. */
  async function deadlockCount(): Promise<number> {
    // A backend publishes its counters when it goes idle, at most once a
    // second unless forced. Force both racing backends, then idle them.
    for (const session of [actor, closer]) {
      await session.query("SELECT pg_stat_force_next_flush()");
      await session.query("SELECT 1");
    }
    const [row] = await env.readCommitted<{ deadlocks: string }>(
      "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()",
    );
    return Number(row?.deadlocks ?? 0);
  }

  describe("native Canvas update", () => {
    async function seedCanvas(review: "plan" | "result" = "plan") {
      const seeded = await seedGoalChild({ slack: true, review });
      const session = buildMcpSession(seeded.s, "coordinator", {
        isSlackTask: true,
        taskDeliveryCode: "not_required",
      });
      const created = await mcpCreateDocument(seeder.db, session, {
        title: "Scratchpad",
        kind: "canvas",
        body: "Draft one.",
        rationale: "Seed the goal reviewer cancellation race.",
      });
      await runCanvasSyncDrainLane(seeder.db);
      const { server, handlers } = captureServer();
      registerDocumentHybridTools(
        server,
        actor.db,
        session,
        passthroughRunTool,
        fencedRunner(actor.db, session),
        refusingIoRunner,
      );
      const update = handlers.get("update_document");
      if (!update) throw new Error("update_document was not registered");
      const runUpdate = () =>
        update(
          { ref: created.resultRef, body: "Draft two.", rationale: "Refresh the scratchpad." },
          { requestId: ulid() },
        );
      return { seeded, runUpdate };
    }

    it("queues the close on the Canvas lock while the update waits for the goal", async () => {
      const { seeded, runUpdate } = await seedCanvas();
      const close = await browserClose(seeded);
      await holdGate("SELECT id FROM tasks WHERE id = $1 FOR SHARE", seeded.goalTaskId);
      const updating = runUpdate();
      expect(await env.waitUntilBlocked(actor)).toContain(gate.pid);

      const closing = close();
      expect(await env.waitUntilBlocked(closer)).toContain(actor.pid);
      await gate.query("COMMIT");

      const [updated, closed] = await Promise.allSettled([updating, closing]);
      expectNoPgError(updated);
      expectNoPgError(closed);
      expect(updated).toMatchObject({ status: "fulfilled" });
      expect(closed).toMatchObject({ status: "fulfilled" });
      await expectGoalOwnedStop(seeded);
    }, 180_000);

    it("queues the update on the Canvas lock while the close waits for the child", async () => {
      const { seeded, runUpdate } = await seedCanvas();
      const close = await browserClose(seeded);
      await holdGate("SELECT id FROM tasks WHERE id = $1 FOR SHARE", seeded.s.taskId);
      const closing = close();
      expect(await env.waitUntilBlocked(closer)).toContain(gate.pid);

      const updating = runUpdate();
      expect(await env.waitUntilBlocked(actor)).toContain(closer.pid);
      await gate.query("COMMIT");

      const [updated, closed] = await Promise.allSettled([updating, closing]);
      expectNoPgError(updated);
      expectNoPgError(closed);
      expect(closed).toMatchObject({ status: "fulfilled" });
      await expectGoalOwnedStop(seeded);
    }, 180_000);

    it("queues a Result-review update on the Canvas lock while SpawnFailed holds runtime authority", async () => {
      const { seeded, runUpdate } = await seedCanvas("result");
      const deadlocksBefore = await deadlockCount();
      // The update's MCP fence takes Canvas, then the reviewer's runtime row,
      // which is the coordinator's runtime. The signal holds that runtime FOR
      // SHARE from here until the gate opens.
      const runtimeHeld = barrier();
      const mayContinue = barrier();
      const base = sessionAuthority(seeded.runtimeId, seeded.connectionId, 1);
      const gatedAuthority: SessionAuthority = {
        ...base,
        async assertHeld(tx) {
          await base.assertHeld(tx);
          runtimeHeld.release();
          await mayContinue.wait;
        },
      };
      const failing = spawnFailed(seeded, { session: closer, authority: gatedAuthority });
      await runtimeHeld.wait;

      const updating = runUpdate();
      expect(await env.waitUntilBlocked(actor)).toContain(closer.pid);
      mayContinue.release();

      const [failed, updated] = await Promise.allSettled([failing, updating]);
      expectNoPgError(failed);
      expectNoPgError(updated);
      expect(failed).toMatchObject({ status: "fulfilled" });
      expect(updated).toMatchObject({ status: "fulfilled" });
      // withDbRetry would hide a 40P01 from both outcomes. The server counter
      // still records it.
      expect(await deadlockCount()).toBe(deadlocksBefore);
    }, 180_000);
  });

  describe("coordinator SpawnFailed", () => {
    it("queues the browser close on the Canvas lock while the signal waits for the child", async () => {
      const seeded = await seedGoalChild({ slack: false });
      const close = await browserClose(seeded);
      await holdGate("SELECT id FROM tasks WHERE id = $1 FOR SHARE", seeded.s.taskId);
      const failing = spawnFailed(seeded);
      expect(await env.waitUntilBlocked(actor)).toContain(gate.pid);

      const closing = close();
      expect(await env.waitUntilBlocked(closer)).toContain(actor.pid);
      await gate.query("COMMIT");

      const [failed, closed] = await Promise.allSettled([failing, closing]);
      expectNoPgError(failed);
      expectNoPgError(closed);
      expect(failed).toMatchObject({ status: "fulfilled" });
      expect(closed).toMatchObject({ status: "fulfilled" });
      await expectGoalOwnedStop(seeded);
    }, 180_000);

    it("queues the signal on the Canvas lock while the browser close waits for the child", async () => {
      const seeded = await seedGoalChild({ slack: false });
      const close = await browserClose(seeded);
      await holdGate("SELECT id FROM tasks WHERE id = $1 FOR SHARE", seeded.s.taskId);
      const closing = close();
      expect(await env.waitUntilBlocked(closer)).toContain(gate.pid);

      const failing = spawnFailed(seeded);
      expect(await env.waitUntilBlocked(actor)).toContain(closer.pid);
      await gate.query("COMMIT");

      const [failed, closed] = await Promise.allSettled([failing, closing]);
      expectNoPgError(failed);
      expectNoPgError(closed);
      expect(closed).toMatchObject({ status: "fulfilled" });
      await expectGoalOwnedStop(seeded);
    }, 180_000);
  });
  /**
   * A goal reviewer's loss on its own signal receipt. The receipt holds the
   * reviewer's goal task; the pass belongs to the child. Plan and linked Result
   * passes settle after the receipt commits, so the receipt never waits for the
   * child row: a gate holding the child row cannot stop it from committing.
   */
  describe("goal reviewer loss on the signal receipt", () => {
    async function receiptOutcome(seeded: GoalChild, signalId: string) {
      const receipts = await env.readCommitted<{ result: string }>(
        "SELECT result FROM runtime_signal_receipts WHERE runtime_id = $1 AND signal_id = $2",
        [seeded.runtimeId, signalId],
      );
      const [agent] = await env.readCommitted<{ state: string }>(
        "SELECT state FROM agents WHERE id = $1",
        [seeded.validatorId],
      );
      return { receipts: receipts.map((row) => row.result), agent: agent?.state };
    }

    async function passOutcome(seeded: GoalChild) {
      const [pass] = await env.readCommitted<{ status: string }>(
        "SELECT status FROM validations WHERE id = $1",
        [seeded.passId],
      );
      const [round] = await env.readCommitted<{ status: string }>(
        "SELECT status FROM validation_rounds WHERE id = $1",
        [seeded.roundId],
      );
      return { pass: pass?.status, round: round?.status };
    }

    const expected = {
      plan: { pass: "unavailable", round: "cancelled" },
      result: { pass: "errored", round: "cancelled" },
    } as const;

    for (const review of ["plan", "result"] as const) {
      for (const ingress of ["AgentStateChanged", "SpawnFailed"] as const) {
        it(`commits the ${ingress} receipt for a ${review} pass while the child row is held`, async () => {
          const seeded = await seedGoalChild({ slack: false, review });
          if (seeded.target.targetKind === "result") {
            await seeder.db.insert(resultValidationLinks).values({
              id: ulid(),
              projectId: seeded.s.projectId,
              taskId: seeded.s.taskId,
              resultId: seeded.target.resultId,
              attemptId: seeded.target.attemptId,
              validationId: seeded.passId,
              validationTaskId: seeded.s.taskId,
            });
          }
          const startEffectId = ulid();
          if (ingress === "SpawnFailed") {
            await seeder.db.insert(taskEffects).values({
              id: startEffectId,
              taskId: seeded.goalTaskId,
              effectKind: "runtime_wake",
              target: String(seeded.validatorId),
              agentId: String(seeded.validatorId),
              runtimeId: seeded.runtimeId,
              executionGeneration: 0,
              spawnIncarnationId: seeded.validatorIncarnationId,
              originCycle: 0,
              state: "ambiguous",
              attemptState: "dispatched",
              payload: { reason: "goal reviewer wake" },
            });
          }
          const signalId = crypto.randomUUID();
          const identity = {
            streamEpoch: seeded.streamEpoch,
            stateSequence: 1,
            agentId: String(seeded.validatorId),
            executionGeneration: 0,
            spawnIncarnationId: seeded.validatorIncarnationId,
          };
          await holdGate("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", seeded.s.taskId);
          await gate.query("SELECT task_id FROM task_states WHERE task_id = $1 FOR UPDATE", [
            seeded.s.taskId,
          ]);
          setTestDb(actor.db);
          const handled = handleRuntimeSignal(
            ingress === "SpawnFailed"
              ? {
                  type: "SpawnFailed",
                  ...identity,
                  error: "goal reviewer could not start",
                  errorClass: "permanent",
                }
              : {
                  type: "AgentStateChanged",
                  ...identity,
                  turnEpoch: 0,
                  state: { newState: "errored", errorType: "auth_failure" },
                },
            testSignalContext({
              runtimeId: seeded.runtimeId,
              connectionId: seeded.connectionId,
              signalId,
              sessionAuthority: sessionAuthority(seeded.runtimeId, seeded.connectionId, 1),
              isSessionAuthoritative: () => true,
            }),
          );
          void handled.catch(() => undefined);
          try {
            // Only the postcommit settlement reaches the held child row.
            await env.waitUntilBlockedBy([actor], gate);
            expect(await receiptOutcome(seeded, signalId)).toEqual({
              receipts: ["completed"],
              agent: "errored",
            });
            expect(await passOutcome(seeded)).toEqual({ pass: "running", round: "running" });
          } finally {
            await gate.query("ROLLBACK");
          }
          await handled;
          await flushBackgroundWork();
          expect(await passOutcome(seeded)).toEqual(expected[review]);
          if (ingress === "SpawnFailed") {
            const [effect] = await env.readCommitted<{ state: string }>(
              "SELECT state FROM task_effects WHERE id = $1",
              [startEffectId],
            );
            expect(effect?.state).toBe("dead");
          }
        }, 120_000);
      }
    }
  });
});
