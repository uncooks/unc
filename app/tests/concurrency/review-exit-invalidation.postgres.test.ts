import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { updateTaskPolicy } from "../helpers/fixtures";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
/* eslint-disable @typescript-eslint/no-restricted-types -- the fake MCP server narrows SDK callback internals at the registration boundary */
/**
 * Leaving Result review closes the submitted attempt and cancels its running
 * validation round in the same transaction. Two writers can do that at once:
 * a resuming input (`deliverOrQueueToAgent` with `assessmentIntent: "resume"`
 * on a root handle, blocking prelock)
 * and a runtime-authenticated MCP tool whose fence locks the same validation
 * owners. Both lock the session task before the validators that live in it,
 * so neither can wait on the other while holding a validator row. Staged
 * memory writes preserve review and lock the owning goal before the child.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { RETIRED_STOP_REASON } from "@/server/db/lifecycle";
import {
  agents,
  artifacts,
  memoryKinds,
  memoryStages,
  resultAttempts,
  runtimes,
  tasks,
} from "@/server/db/schema";
import { deliverOrQueueToAgent } from "@/server/engine/delivery";
import { insertArtifact, reserveArtifactInsert } from "@/server/engine/artifacts";
import { resolveMemoryWriteDestination } from "@/server/engine/memory/stage-context";
import { writeStagedMemory } from "@/server/engine/memory/stage-store";
import { openRound } from "@/server/engine/validation-rounds";
import { withRuntimeMcpMutationFence } from "@/server/mcp/mutation-authority";
import {
  errText,
  okJson,
  type RunMutationTool,
  type RunPhasedMutationTool,
  type RunTool,
} from "@/server/mcp/register-tools";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { registerCoordinatorTools } from "@/server/mcp/tools/coordinator";
import { registerTodoTools } from "@/server/mcp/tools/todos";
import { registerGoalieTools } from "@/server/mcp/tools/goalie";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { resolveForkContext, completeForkContext } from "@/server/runtime/fork-context-waiter";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { resolveTaskState } from "@/server/task-state/resolve";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { verifyAgentLifecycleProjection } from "../helpers/lifecycle-projection";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  seedCoveringUserChat,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { deadlockCount, nowaitProbe } from "../helpers/postgres-lock-probes";
import { seedSubmittedResultV2 } from "../helpers/result-fixtures";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { allocateProjectArtifactSerial } from "@/server/artifacts/project-serial";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

const CONNECTION_ID = "review-exit-connection";

vi.mock("@/server/engine/memory/embedding/embed", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/engine/memory/embedding/embed")>()),
  embed: (texts: string[]) =>
    Promise.resolve(
      texts.map(() => Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0))),
    ),
  embedOne: () => Promise.resolve(Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0))),
}));

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("test-jwt")),
  getMcpJwtSecret: vi.fn(() => "test-secret"),
}));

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

async function runFencedBody(run: () => Promise<unknown>) {
  try {
    const value = await run();
    const wire =
      typeof value === "object" && value !== null && "_brand" in value && "data" in value
        ? (value as { data: JsonValue }).data
        : (value as JsonValue);
    return okJson(wire);
  } catch (error) {
    return errText(error instanceof Error ? error.message : "error");
  }
}

function fencedRunner(db: AppDb, session: ResolvedMcpSession): RunMutationTool {
  return (name, _input, fn, options) =>
    runFencedBody(() => withRuntimeMcpMutationFence(db, session, name, fn, options));
}

function fencedPhasedRunner(db: AppDb, session: ResolvedMcpSession): RunPhasedMutationTool {
  return (name, _input, fn) =>
    runFencedBody(() =>
      fn(db, (body, options) => withRuntimeMcpMutationFence(db, session, name, body, options)),
    );
}

function expectNotDeadlock(result: PromiseSettledResult<unknown>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code).not.toBe("40P01");
}

function toolText(result: PromiseSettledResult<Awaited<ReturnType<Handler>>>): string {
  if (result.status !== "fulfilled") throw result.reason;
  return result.value.content[0]?.text ?? "";
}

const extra = () => ({ requestId: ulid() });

interface Fixture {
  s: ScaffoldResult;
  runtimeId: string;
  session: ResolvedMcpSession;
  worker: { id: number; wireName: string };
  validatorId: number;
  attemptId: string;
  resultId: string;
  roundId: string | null;
}

describePostgres("Result review exit under concurrent owners", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let holder: PostgresSession;
  let actor: PostgresSession;
  let chatter: PostgresSession;
  let taskNumber = 91_000;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "review_exit_invalidation",
      schema: { kind: "app" },
    });
    seed = await env.session("review exit seeder");
    holder = await env.session("validator holder");
    actor = await env.session("fenced mcp actor");
    chatter = await env.session("browser chat");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  beforeEach(() => {
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(true);
    vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, CONNECTION_ID, 1),
    );
    runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
  });

  async function insertRuntime(accountId: string): Promise<string> {
    const runtimeId = `review-exit-${ulid().toLowerCase()}`;
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      activeConnectionId: CONNECTION_ID,
      activeConnectionSeq: 1,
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
    await connectTestRuntime(seed.db, runtimeId);
    return runtimeId;
  }

  /**
   * A task in Result review: one submitted attempt, one validator, and when
   * `round` is set a running Result round on that validator. The worker is
   * retired (`stopped`) or idle on the task runtime (`idle`, a fork source).
   */
  async function fixture(opts: {
    worker: "stopped" | "idle";
    /** The task itself is a goal and the session is its goalie. */
    goal?: boolean;
    goalChild?: boolean;
    validatorOnGoal?: boolean;
    round?: boolean;
  }): Promise<Fixture> {
    taskNumber += 1;
    const s = await scaffoldTask(seed.db, {
      freezeGitExecution: true,
      withWorker: true,
      workerState: opts.worker === "idle" ? "idle" : "unknown",
      coordinatorState: "working",
      taskNumber,
      taskSlug: `review-exit-${String(taskNumber)}`,
    });
    const worker = s.worker;
    if (!worker) throw new Error("scaffold worker missing");
    const runtimeId = await insertRuntime(s.accountId);
    await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
    await seed.db
      .update(agents)
      .set(
        opts.worker === "idle"
          ? { runtimeId, sessionId: crypto.randomUUID(), sessionProvisional: false, pid: null }
          : {
              runtimeId,
              state: "unknown",
              pid: null,
              intentionalStopAt: new Date(),
              stopReason: RETIRED_STOP_REASON,
            },
      )
      .where(eq(agents.id, worker.id));
    if (opts.worker === "idle") {
      const [source] = await seed.db.select().from(agents).where(eq(agents.id, worker.id));
      if (!source?.sessionId || source.sessionProvisional)
        throw new Error("fork source session not ready");
      const identity = {
        agentId: worker.id,
        runtimeId,
        executionGeneration: source.executionGeneration + 1,
        spawnIncarnationId: crypto.randomUUID(),
      };
      await seed.db.transaction(async (tx) => {
        const requested = await appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: worker.id,
          previousLifecycleEventId: source.lastLifecycleEventId,
          dedupeKey: `review-fork-request:${identity.spawnIncarnationId}`,
          source: "system",
          payload: { type: "AgentLifecycleSpawnRequested", ...identity },
        });
        const spawned = await appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: worker.id,
          previousLifecycleEventId: requested.event.id,
          dedupeKey: `review-fork-spawned:${identity.spawnIncarnationId}`,
          source: "runtime",
          payload: {
            type: "AgentLifecycleSpawned",
            ...identity,
            pid: 1000 + worker.id,
            turnEpoch: 0,
          },
        });
        await appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: worker.id,
          previousLifecycleEventId: spawned.event.id,
          dedupeKey: `review-fork-idle:${identity.spawnIncarnationId}`,
          source: "runtime",
          payload: { type: "AgentLifecycleStateChanged", ...identity, state: "idle", turnEpoch: 0 },
        });
        await verifyAgentLifecycleProjection(tx, s.taskId, worker.id);
      });
      const [ready] = await seed.db.select().from(agents).where(eq(agents.id, worker.id));
      expect(ready).toMatchObject({
        id: worker.id,
        runtimeId,
        executionGeneration: identity.executionGeneration,
        turnIncarnationId: identity.spawnIncarnationId,
        state: "idle",
        pid: 1000 + worker.id,
        sessionId: source.sessionId,
        sessionProvisional: false,
      });
    }
    let validatorOwner = s;
    if (opts.goalChild) {
      taskNumber += 1;
      const goal = await scaffoldTask(seed.db, {
        withWorker: false,
        coordinatorState: "working",
        taskNumber,
        taskSlug: `review-exit-goal-${String(taskNumber)}`,
        accountId: s.accountId,
        userId: s.userId,
      });
      if (opts.validatorOnGoal) validatorOwner = { ...goal, projectId: s.projectId };
      await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal", projectId: s.projectId });
      await updateTaskPolicy(seed.db, s.taskId, {
        goalTaskId: goal.taskId,
        relatedTaskId: goal.taskId,
      });
    }
    if (opts.goal) await updateTaskPolicy(seed.db, s.taskId, { kind: "goal" });
    const topology = await createValidatorTopology(seed.db, validatorOwner, {
      count: 1,
      executionGenerations: [5],
    });
    const validator = topology.validators[0];
    if (!validator) throw new Error("validator fixture missing");
    const result = await seedSubmittedResultV2(seed.db, s.taskId, { summary: "Ready" });
    let roundId: string | null = null;
    if (opts.round !== false) {
      const opened = await openRound(seed.db, {
        target: { kind: "result", taskId: s.taskId, ...result },
        requester: { kind: "system", validatorOwnerTaskId: validatorOwner.taskId },
        passes: [{ assignment: "Review the Result" }],
      });
      roundId = opened.roundId;
    }
    const session = buildMcpSession(s, "coordinator", {
      runtimeId,
      requirePlanApproval: false,
      ...(opts.goal ? { taskKind: "goal" as const, isGoalie: true, scopeTaskId: s.taskId } : {}),
    });
    return {
      s,
      runtimeId,
      session,
      worker: { id: worker.id, wireName: worker.wireName },
      validatorId: validator.agent.id,
      attemptId: result.attemptId,
      resultId: result.resultId,
      roundId,
    };
  }

  it.each(["staged memory", "file artifact"] as const)(
    "%s prelocks goal owners before child and card counters without deadlock",
    async (writer) => {
      const f = await fixture({ worker: "stopped", goalChild: true, validatorOnGoal: true });
      const [child] = await seed.db.select().from(tasks).where(eq(tasks.id, f.s.taskId));
      const goalId = child?.goalTaskId;
      if (!goalId) throw new Error("missing goal");
      const [attempt] = await seed.db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, f.attemptId));
      if (!attempt?.submittedAt) throw new Error("missing submitted attempt");
      // A changed frozen input makes the next artifact mutation invalidate review.
      await seed.db.insert(artifacts).values({
        ...(await allocateProjectArtifactSerial(seed.db, f.s.taskId)),
        id: ulid(),
        taskId: f.s.taskId,
        type: "file",
        title: "Changed output",
        refData: { filename: "changed-output" },
        createdAt: new Date(attempt.submittedAt.getTime() + 1000),
      });
      const baseline = await deadlockCount(env, [holder, actor]);
      await seed.db.insert(memoryKinds).values({
        id: ulid(),
        projectId: f.s.projectId,
        name: "entity",
        description: "Reusable knowledge",
      });
      const destination = await resolveMemoryWriteDestination(actor.db, f.session);
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [goalId]);
      const run =
        writer === "staged memory"
          ? writeStagedMemory(
              actor.db,
              f.session,
              destination,
              "save_memory",
              {
                kind: "entity",
                description: "Staged reusable guidance",
                content: "Bound all retry attempts.",
              },
              15,
              new Set(),
            )
          : withRuntimeMcpMutationFence(actor.db, f.session, "present_file", async (db) =>
              db.transaction(async (tx) => {
                const reservation = await reserveArtifactInsert(tx, {
                  projectId: f.s.projectId,
                  taskId: f.s.taskId,
                });
                await insertArtifact(
                  tx,
                  {
                    id: ulid(),
                    taskId: f.s.taskId,
                    type: "file",
                    title: "Additional output",
                    refData: { filename: "additional-output" },
                  },
                  { reservation, resultInvalidationPostcommit: [] },
                );
              }),
            );
      const settled = Promise.allSettled([run]);
      try {
        expect(await env.waitUntilBlocked(actor, { operation: run })).toContain(holder.pid);
        expect(
          await nowaitProbe(seed, "SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
            f.s.taskId,
          ]),
        ).toBe("acquired");
        // The owner writer can reach the same counter while the child writer waits on its goal.
        await holder.query("SET LOCAL lock_timeout = '2s'");
        await holder.query(
          "UPDATE project_task_card_counters SET seq = seq + 1 WHERE project_id = $1",
          [f.s.projectId],
        );
      } finally {
        await holder.query("COMMIT");
      }
      const [outcome] = await settled;
      if (outcome.status === "rejected") throw outcome.reason;
      const [closed] = await seed.db
        .select()
        .from(resultAttempts)
        .where(eq(resultAttempts.id, f.attemptId));
      expect(closed?.state).toBe(writer === "staged memory" ? "submitted" : "invalidated");
      const heads = await seed.db
        .select()
        .from(memoryStages)
        .where(eq(memoryStages.ownerTaskId, f.s.taskId));
      if (writer === "staged memory") {
        expect(heads).toMatchObject([
          { status: "pending", description: "Staged reusable guidance" },
        ]);
        expect(heads).toHaveLength(1);
      } else {
        expect(heads).toEqual([]);
      }
      const rounds = await env.readCommitted<{ status: string }>(
        "SELECT status FROM validation_rounds WHERE id = $1",
        [f.roundId],
      );
      expect(rounds[0]?.status).toBe(writer === "staged memory" ? "running" : "cancelled");
      expect(await deadlockCount(env, [holder, actor])).toBe(baseline);
    },
  );

  function coordinatorHandler(f: Fixture, name: string): Handler {
    const { server, handlers } = captureServer();
    if (name === "assign") {
      registerTodoTools(
        server,
        actor.db,
        f.session,
        passthroughRunTool,
        fencedRunner(actor.db, f.session),
        fencedPhasedRunner(actor.db, f.session),
      );
    } else {
      registerCoordinatorTools(
        server,
        actor.db,
        f.session,
        passthroughRunTool,
        fencedRunner(actor.db, f.session),
        undefined,
        fencedPhasedRunner(actor.db, f.session),
        true,
      );
    }
    const found = handlers.get(name);
    if (!found) throw new Error(`${name} was not registered`);
    return found;
  }

  function goalieHandler(f: Fixture, name: string): Handler {
    const { server, handlers } = captureServer();
    registerGoalieTools(server, f.session, fencedRunner(actor.db, f.session));
    const found = handlers.get(name);
    if (!found) throw new Error(`${name} was not registered`);
    return found;
  }

  async function chat(f: Fixture, text: string, seeded?: string) {
    const triggeringEventId = seeded ?? (await seedCoveringUserChat(seed.db, f.s.taskId, text));
    return deliverOrQueueToAgent(chatter.db, {
      kind: "user_chat",
      taskId: f.s.taskId,
      targetAgentId: f.s.coordinator.id,
      payload: text,
      interruptAfterInput: false,
      notificationId: `chat:${ulid()}`,
      triggeringEventId,
      recordSystemInput: false,
      // A person's chat keeps the review; this writer is the input that leaves it.
      assessmentIntent: "resume",
    });
  }

  /** The attempt closed exactly once and no Result round is left running for it. */
  async function expectClosedOnce(f: Fixture): Promise<void> {
    const [attempt] = await env.readCommitted<{ state: string }>(
      "SELECT state FROM result_attempts WHERE id = $1",
      [f.attemptId],
    );
    expect(attempt?.state).toBe("invalidated");
    expect(await resolveTaskState(seed.db, f.s.taskId)).toMatchObject({
      phase: "execute",
      activeResultValidationRoundId: null,
    });
    const exits = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM events WHERE task_id = $1 AND event_type = 'ResultInvalidated'",
      [f.s.taskId],
    );
    expect(exits[0]?.count).toBe("1");
    const notices = await env.readCommitted<{ count: string }>(
      "SELECT count(*)::text AS count FROM pending_agent_inputs WHERE notification_id = $1",
      [`result-review-exit:${f.attemptId}`],
    );
    expect(notices[0]?.count).toBe("1");
    const running = await env.readCommitted<{ id: string }>(
      "SELECT id FROM validation_rounds WHERE attempt_id = $1 AND status = 'running'",
      [f.attemptId],
    );
    expect(running).toEqual([]);
    if (f.roundId !== null) {
      const [round] = await env.readCommitted<{ status: string }>(
        "SELECT status FROM validation_rounds WHERE id = $1",
        [f.roundId],
      );
      expect(round?.status).toBe("cancelled");
      const live = await env.readCommitted<{ id: string }>(
        "SELECT id FROM validations WHERE round_id = $1 AND status IN ('queued', 'running')",
        [f.roundId],
      );
      expect(live).toEqual([]);
    }
  }

  /**
   * Park the tool behind a holder on the validator row, queue chat behind the
   * task the tool holds, release the holder, and let both finish.
   */
  async function raceBehindValidator<T>(
    f: Fixture,
    tool: () => Promise<T>,
  ): Promise<[PromiseSettledResult<T>, PromiseSettledResult<unknown>]> {
    // The UserChat row goes in first: its insert waits on a held task row.
    const chatEventId = await seedCoveringUserChat(seed.db, f.s.taskId, "one more thing");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM agents WHERE id = $1 FOR UPDATE", [f.validatorId]);
    const toolRun = tool();
    let chatRun: Promise<unknown> = Promise.resolve();
    try {
      expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);
      chatRun = chat(f, "one more thing", chatEventId);
      // The tool holds the session task while it waits on the validator row.
      expect(await env.waitUntilBlocked(chatter)).toContain(actor.pid);
    } finally {
      await holder.query("COMMIT");
    }
    return Promise.allSettled([toolRun, chatRun]);
  }

  it.each([
    ["an ordinary task", false],
    ["a goal child", true],
  ])(
    "closes the attempt once when assign revives a worker during %s while chat leaves review",
    async (_label, goalChild) => {
      const f = await fixture({ worker: "stopped", goalChild });
      const assign = coordinatorHandler(f, "assign");

      const [assigned, chatted] = await raceBehindValidator(f, () =>
        assign({ agent_id: f.worker.wireName, content: "pick it back up" }, extra()),
      );

      expectNotDeadlock(assigned);
      expectNotDeadlock(chatted);
      expect(chatted.status).toBe("fulfilled");
      expect(assigned.status === "fulfilled" ? assigned.value.isError : "rejected").toBe(undefined);
      expect(JSON.parse(toolText(assigned))).toMatchObject({ queued: true });
      await expectClosedOnce(f);
      const revived = await env.readCommitted<{ intentional_stop_at: Date | null }>(
        "SELECT intentional_stop_at FROM agents WHERE id = $1",
        [f.worker.id],
      );
      expect(revived[0]?.intentional_stop_at).toBeNull();
    },
  );

  it("closes a goal Result once when lower goal progress reopens it while chat leaves review", async () => {
    const f = await fixture({ worker: "stopped", goal: true });
    const setProgress = goalieHandler(f, "set_task_progress");

    const [reopened, chatted] = await raceBehindValidator(f, () =>
      setProgress({ pct: 50, note: "merge main first" }, extra()),
    );

    expectNotDeadlock(reopened);
    expectNotDeadlock(chatted);
    expect(chatted.status).toBe("fulfilled");
    expect(reopened.status === "fulfilled" ? reopened.value.isError : "rejected").toBe(undefined);
    expect(JSON.parse(toolText(reopened))).toMatchObject({ progress_pct: 50, reached: false });
    await expectClosedOnce(f);
    const [goal] = await env.readCommitted<{ progress_pct: number }>(
      "SELECT progress_pct FROM tasks WHERE id = $1",
      [f.s.taskId],
    );
    expect(goal?.progress_pct).toBe(50);
  });

  it("forks during review while chat leaves review, with no fork failed by a lock conflict", async () => {
    const f = await fixture({ worker: "idle" });
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      const command = args[1];
      if (command.type === "SpawnAgent" && command.forkFrom) {
        await completeForkContext(seed.db, args[0], {
          attemptId: command.forkFrom.attemptId,
          agentId: Number(command.agentId),
        });
        resolveForkContext(command.forkFrom.attemptId, Number(command.agentId));
      }
      return ack;
    });
    const forkAgent = coordinatorHandler(f, "fork_agent");

    const [forked, chatted] = await raceBehindValidator(f, () =>
      forkAgent({ source_agent_id: f.worker.wireName, n: 1, assignments: ["fork it"] }, extra()),
    );

    expectNotDeadlock(forked);
    expectNotDeadlock(chatted);
    expect(chatted.status).toBe("fulfilled");
    const body = JSON.parse(toolText(forked)) as { forks?: { status: string }[] };
    expect(body.forks?.map((fork) => fork.status)).toEqual(["spawned"]);
    const failed = await env.readCommitted<{ id: number }>(
      `SELECT id FROM agents WHERE task_id = $1 AND wire_name NOT IN ('coordinator', 'worker')
         AND state = 'errored'`,
      [f.s.taskId],
    );
    expect(failed).toEqual([]);
    await expectClosedOnce(f);
  });

  it.each([
    ["chat queues first", "chat"],
    ["round admission queues first", "admission"],
  ] as const)("leaves no running round for the closed attempt when %s", async (_label, first) => {
    const f = await fixture({ worker: "stopped", round: false });
    const admitter = await env.session(`round admitter ${first}`);
    const admit = () =>
      openRound(admitter.db, {
        target: {
          kind: "result",
          taskId: f.s.taskId,
          resultId: f.resultId,
          attemptId: f.attemptId,
        },
        requester: { kind: "system", validatorOwnerTaskId: f.s.taskId },
        passes: [{ assignment: "Review the Result" }],
      });

    // The UserChat row goes in first: its insert waits on a held task row.
    const chatEventId = await seedCoveringUserChat(seed.db, f.s.taskId, "during admission");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.s.taskId]);
    let admission: Promise<unknown> | undefined;
    let chatting: Promise<unknown> | undefined;
    try {
      if (first === "chat") {
        chatting = chat(f, "during admission", chatEventId);
        expect(await env.waitUntilBlocked(chatter)).toContain(holder.pid);
        admission = admit();
        expect(await env.waitUntilBlocked(admitter)).not.toHaveLength(0);
      } else {
        admission = admit();
        expect(await env.waitUntilBlocked(admitter)).toContain(holder.pid);
        chatting = chat(f, "during admission", chatEventId);
        expect(await env.waitUntilBlocked(chatter)).not.toHaveLength(0);
      }
    } finally {
      await holder.query("COMMIT");
    }
    const [admitted, chatted] = await Promise.allSettled([admission, chatting]);
    expectNotDeadlock(admitted);
    expectNotDeadlock(chatted);
    expect(chatted.status).toBe("fulfilled");
    const rounds = await env.readCommitted<{ id: string }>(
      "SELECT id FROM validation_rounds WHERE attempt_id = $1",
      [f.attemptId],
    );
    // Either admission found the attempt closed, or it committed first and
    // the exit, its witness stale, retried and cancelled the admitted round.
    expect(rounds).toHaveLength(admitted.status === "fulfilled" ? 1 : 0);
    await expectClosedOnce({ ...f, roundId: rounds[0]?.id ?? null });
  });
});
