import { fixtureCodePin } from "../helpers/fixtures";
import { flushBackgroundWork } from "@/server/engine/background";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/* eslint-disable @typescript-eslint/no-restricted-types -- the fake MCP server narrows SDK callback internals at the registration boundary */
/**
 * Lock order between the MCP mutation fence (task row first) and the spawn
 * paths that take the runtime capacity lock. Runtime-signal transactions hold the
 * runtime row and then wait on the task row, so a fenced body that took the
 * runtime row after its task row formed the deadlock cycle these specs pin
 * closed: spawn dispatch runs after the fence commits, and a body that needs
 * runtime capacity has the fence lock those rows before the task row.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type WebSocket from "ws";
import { eq } from "drizzle-orm";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { agents, runtimes, tasks } from "@/server/db/schema";
import { releaseApprovedPlan } from "@/server/engine/plan";
import * as todoCreate from "@/server/engine/todo-create";
import { submissionValidatorPrelock } from "@/server/engine/validator-selection";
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
import { completeForkContext, resolveForkContext } from "@/server/runtime/fork-context-waiter";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { deferredPendingInputTargets } from "@/server/task-state/effects/deferred-dispatch";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { EFFECT_HANDLERS } from "@/server/task-state/effects/routing";
import { installExactCurrentPlanSnapshot } from "../helpers/current-plan-snapshot";
import { transitionAgentToLive } from "@/server/task-state/runtime-capacity";
import { registerUserSubscriber } from "@/server/ui/user-hub";
import {
  buildMcpSession,
  createValidatorTopology,
  scaffoldTask,
  type ScaffoldResult,
} from "../helpers/fixtures";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  pgErrorInfo,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { countCommitted, expireLease, makeAvailable } from "../helpers/postgres-task-state";
import { must } from "../helpers/assert";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { seedSubmittedGoalChildResult } from "../helpers/result-fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

const CONNECTION_ID = "spawn-lock-order-connection";

import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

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

/** Run a tool body the way `runTool` does: strip the `withMcpMeta` carrier, map throws to errors. */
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

/** The production fence. Spawn dispatch and pending-input drains run after its commit. */
function fencedRunner(db: AppDb, session: ResolvedMcpSession): RunMutationTool {
  return (name, _input, fn, options) =>
    runFencedBody(() => withRuntimeMcpMutationFence(db, session, name, fn, options));
}

/** The production phased runner: each `fence` call is its own fenced transaction. */
function fencedPhasedRunner(db: AppDb, session: ResolvedMcpSession): RunPhasedMutationTool {
  return (name, _input, fn) =>
    runFencedBody(() =>
      fn(db, (body, options) => withRuntimeMcpMutationFence(db, session, name, body, options)),
    );
}

function parseResult(result: Awaited<ReturnType<Handler>>): Record<string, JsonValue> {
  return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, JsonValue>;
}

function expectNotDeadlock(result: PromiseSettledResult<unknown>): void {
  if (result.status === "fulfilled") return;
  const error = result.reason instanceof Error ? result.reason : new Error(String(result.reason));
  expect(pgErrorInfo(error).code).not.toBe("40P01");
}

const extra = () => ({ requestId: ulid() });

const RUNTIME_LOCK = /from "runtimes".*for no key update/;
const TASK_LOCK = /from "tasks".*for no key update/;

/** Statements of the transaction the log ends in (after its last `begin`). */
function currentTransaction(log: readonly string[]): string[] {
  const start = log.lastIndexOf("begin");
  return log.slice(start + 1);
}

/**
 * Statements of the first transaction in the log: the fenced one. Post-commit
 * dispatch opens further transactions on the same session, so the last
 * `commit` is not the fence's.
 */
function fencedTransaction(log: readonly string[]): string[] {
  const start = log.indexOf("begin");
  const end = log.indexOf("commit");
  if (start === -1 || end === -1 || end < start) throw new Error("fenced transaction not found");
  return log.slice(start + 1, end);
}

/** Agent ids of every `SpawnAgent` handed to the mocked send, accepted or not. */
function spawnedAgentIds(): string[] {
  return vi
    .mocked(sendRuntimeCommand)
    .mock.calls.filter(([, command]) => command.type === "SpawnAgent")
    .map(([, command]) => (command.type === "SpawnAgent" ? command.agentId : ""))
    .sort();
}

/** Leave no holder transaction and no blocked actor behind for the next case. */
async function settleHolder(holder: PostgresSession, pending: Promise<unknown>): Promise<void> {
  await holder.query("ROLLBACK").catch(() => undefined);
  await Promise.allSettled([pending]);
}

interface Fixture {
  s: ScaffoldResult;
  runtimeId: string;
  session: ResolvedMcpSession;
  worker: { id: number; wireName: string };
}

describePostgres("MCP mutation fence and spawn lock order", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let holder: PostgresSession;
  let actor: PostgresSession;
  let mover: PostgresSession;
  let sweeper: PostgresSession;
  const actorLog: string[] = [];
  let taskNumber = 700;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "mcp-spawn-lock-order", schema: { kind: "app" } });
    seed = await env.session("spawn lock seeder");
    holder = await env.session("spawn lock holder");
    actor = await env.session("fenced mcp actor", {
      onQuery: (query) => {
        actorLog.push(query);
      },
    });
    mover = await env.session("runtime placement mover");
    sweeper = await env.session("effect sweeper");
  }, 180_000);

  afterAll(async () => {
    await env.destroy();
  });

  afterEach(async () => {
    await flushBackgroundWork();
  });

  beforeEach(async () => {
    await flushBackgroundWork();
    actorLog.length = 0;
    vi.restoreAllMocks();
    vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation((id) =>
      sessionAuthority(id, CONNECTION_ID, 1),
    );
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(true);
    runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
  });

  async function insertRuntime(accountId: string, label: string): Promise<string> {
    const runtimeId = `spawn-lock-${label}-${ulid().toLowerCase()}`;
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

  /** A running task with a pinned connected runtime and one pre-created worker. */
  async function fixture(
    opts: { workerState?: "unknown" | "idle"; taskStatus?: "completed" | "review" } = {},
  ): Promise<Fixture> {
    taskNumber += 1;
    const s = await scaffoldTask(seed.db, {
      freezeGitExecution: true,
      withWorker: true,
      workerState: opts.workerState ?? "unknown",
      coordinatorState: "working",
      taskNumber,
      taskSlug: `spawn-lock-${String(taskNumber)}`,
      ...(opts.taskStatus ? { taskStatus: opts.taskStatus } : {}),
    });
    const worker = s.worker;
    if (!worker) throw new Error("scaffold worker missing");
    const runtimeId = await insertRuntime(s.accountId, "task");
    await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
    await seed.db.update(agents).set({ runtimeId }).where(eq(agents.id, s.coordinator.id));
    await seed.db
      .update(agents)
      .set({
        runtimeId: opts.workerState === "idle" ? runtimeId : null,
        sessionId: opts.workerState === "idle" ? crypto.randomUUID() : null,
        sessionProvisional: false,
        pid: null,
      })
      .where(eq(agents.id, worker.id));
    const session = buildMcpSession(s, "coordinator", { runtimeId, requirePlanApproval: false });
    return { s, runtimeId, session, worker };
  }

  function coordinatorHandlers(session: ResolvedMcpSession): Map<string, Handler> {
    const { server, handlers } = captureServer();
    registerCoordinatorTools(
      server,
      actor.db,
      session,
      passthroughRunTool,
      fencedRunner(actor.db, session),
      undefined,
      fencedPhasedRunner(actor.db, session),
      true,
    );
    return handlers;
  }

  function todoHandlers(session: ResolvedMcpSession): Map<string, Handler> {
    const { server, handlers } = captureServer();
    registerTodoTools(
      server,
      actor.db,
      session,
      passthroughRunTool,
      fencedRunner(actor.db, session),
      fencedPhasedRunner(actor.db, session),
    );
    return handlers;
  }

  function handler(handlers: Map<string, Handler>, name: string): Handler {
    const found = handlers.get(name);
    if (!found) throw new Error(`${name} was not registered`);
    return found;
  }

  async function newWorkers(taskId: string) {
    return env.readCommitted<{ id: number; wire_name: string; execution_generation: number }>(
      `SELECT id, wire_name, execution_generation FROM agents
        WHERE task_id = $1 AND wire_name NOT IN ('coordinator', 'worker') ORDER BY wire_name`,
      [taskId],
    );
  }

  it.each(["idle", "unknown"] as const)(
    "commits add_worker with a %s worker before dispatch waits on the runtime row",
    async (workerState) => {
      const f = await fixture({ workerState });
      const addWorker = handler(coordinatorHandlers(f.session), "add_worker");

      await holder.query("BEGIN");
      await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR SHARE", [f.runtimeId]);
      const pending = addWorker(
        { agent_id: "worker", n: 2, assignments: ["first", "second"] },
        extra(),
      );
      try {
        expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);

        // The fenced transaction is over: rows, inputs and owners are committed
        // while the actor waits on the runtime row in post-commit dispatch.
        const rows = await newWorkers(f.s.taskId);
        expect(rows.map((row) => row.wire_name)).toEqual(["dev_2", "dev_3"]);
        const dispatched = rows;
        for (const row of dispatched) {
          expect(
            await countCommitted(env, "pending_agent_inputs", "target_agent_id = $1", [row.id]),
          ).toBe(1);
          expect(
            await countCommitted(
              env,
              "task_effects",
              "task_id = $1 AND effect_kind = 'agent_spawn_request' AND target = $2",
              [f.s.taskId, `${String(row.id)}:${String(row.execution_generation)}`],
            ),
          ).toBe(1);
        }
        const fenced = fencedTransaction(actorLog);
        expect(fenced.some((query) => TASK_LOCK.test(query))).toBe(true);
        expect(fenced.some((query) => RUNTIME_LOCK.test(query))).toBe(false);

        // A runtime-first transaction reaching for the task row must not wait on
        // this actor: that wait is the other half of the deadlock.
        await holder.query("SET LOCAL lock_timeout = '2s'");
        // Capacity waiters cannot retain project SHARE: a queued project writer
        // would otherwise prevent this runtime holder from reading the project.
        await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
          f.s.projectId,
        ]);
        await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.s.taskId]);
        await holder.query("COMMIT");

        const [settled] = await Promise.allSettled([pending]);
        expectNotDeadlock(settled);
        if (settled.status !== "fulfilled") throw settled.reason;
        expect(settled.value.isError).toBeUndefined();
        expect(parseResult(settled.value)).toEqual({
          workers: [
            { agent_id: "dev_2", status: "spawned" },
            { agent_id: "dev_3", status: "spawned" },
          ],
        });
        expect(spawnedAgentIds()).toEqual(dispatched.map((row) => String(row.id)).sort());
      } finally {
        await settleHolder(holder, pending);
      }
    },
  );

  it("spawn send admission takes capacity before any project SHARE fence", async () => {
    const f = await fixture({ workerState: "idle" });
    const addWorker = handler(coordinatorHandlers(f.session), "add_worker");
    const intercepted = barrier();
    let held = false;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (args[1].type === "SpawnAgent" && !held) {
        held = true;
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR SHARE", [f.runtimeId]);
        intercepted.release();
      }
      return acceptRuntimeCommand(...args);
    });
    const pending = addWorker({ agent_id: "worker", n: 1, assignments: ["work"] }, extra());
    const settled = Promise.allSettled([pending]);
    try {
      await intercepted.wait;
      expect(await env.waitUntilBlocked(actor, { operation: pending })).toContain(holder.pid);
      await holder.query("SELECT id FROM projects WHERE id = $1 FOR NO KEY UPDATE NOWAIT", [
        f.s.projectId,
      ]);
      await holder.query("COMMIT");
      const result = await pending;
      expect(result.isError).toBeUndefined();
    } finally {
      await holder.query("ROLLBACK");
      await settled;
    }
  });

  it("keeps a durable owner when the post-commit dispatch fails, and the sweeper finishes it", async () => {
    const f = await fixture({ workerState: "idle" });
    const addWorker = handler(coordinatorHandlers(f.session), "add_worker");
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("runtime socket closed"));

    const result = await addWorker({ agent_id: "worker", n: 1, assignments: ["only"] }, extra());
    expect(result.isError).toBeUndefined();
    expect(parseResult(result)).toEqual({ workers: [{ agent_id: "dev_2", status: "spawned" }] });
    const [row] = await newWorkers(f.s.taskId);
    if (!row) throw new Error("worker row missing");
    // One send was attempted and refused; nothing was accepted.
    expect(spawnedAgentIds()).toEqual([String(row.id)]);
    vi.mocked(sendRuntimeCommand).mockClear();
    vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);

    const owners = await env.readCommitted<{ id: string; effect_kind: string; state: string }>(
      `SELECT id, effect_kind, state FROM task_effects
        WHERE task_id = $1
          AND effect_kind IN ('agent_spawn_request', 'runtime_spawn')
          AND state IN ('pending', 'leased', 'ambiguous')
          AND (target = $2 OR agent_id = $3)`,
      [f.s.taskId, `${String(row.id)}:${String(row.execution_generation)}`, String(row.id)],
    );
    expect(owners.length).toBeGreaterThan(0);

    // The sweeper picks the owner up once its lease and backoff are over. The
    // request converts into a `runtime_spawn` child on the first pass, and that
    // child sends on the next, so sweep until the command is on the wire.
    for (let pass = 0; pass < 4 && spawnedAgentIds().length === 0; pass += 1) {
      const live = await env.readCommitted<{ id: string; state: string }>(
        `SELECT id, state FROM task_effects
          WHERE task_id = $1
            AND effect_kind IN ('agent_spawn_request', 'runtime_spawn')
            AND state IN ('pending', 'leased')`,
        [f.s.taskId],
      );
      for (const effect of live) {
        if (effect.state === "leased") await expireLease(sweeper, effect.id);
        await makeAvailable(sweeper, effect.id);
      }
      await runEffectSweep(sweeper.db, { effectIds: live.map((effect) => effect.id) });
    }
    expect(spawnedAgentIds()).toEqual([String(row.id)]);
  });

  it("refuses every worker on a closed task and on a non-validator role in assess", async () => {
    for (const taskStatus of ["completed", "review"] as const) {
      const f = await fixture({ taskStatus, workerState: "idle" });
      const addWorker = handler(coordinatorHandlers(f.session), "add_worker");
      const result = await addWorker(
        { agent_id: "worker", n: 2, assignments: ["a", "b"] },
        extra(),
      );
      expect(result.isError).toBeUndefined();
      expect(parseResult(result)).toEqual({
        workers: [
          {
            agent_id: "dev",
            status: "failed",
            error: "task phase does not permit spawning a worker",
          },
          {
            agent_id: "dev",
            status: "failed",
            error: "task phase does not permit spawning a worker",
          },
        ],
      });
      expect(await newWorkers(f.s.taskId)).toEqual([]);
      expect(
        await countCommitted(env, "todos", "task_id = $1 AND kind = 'assignment'", [f.s.taskId]),
      ).toBe(0);
      expect(await countCommitted(env, "pending_agent_inputs", "task_id = $1", [f.s.taskId])).toBe(
        0,
      );
      expect(
        await countCommitted(
          env,
          "task_effects",
          "task_id = $1 AND effect_kind = 'agent_spawn_request'",
          [f.s.taskId],
        ),
      ).toBe(0);
      expect(spawnedAgentIds()).toEqual([]);
    }
  });

  it("rolls back only the failed worker's savepoint and dispatches one claim", async () => {
    const f = await fixture({ workerState: "idle" });
    const addWorker = handler(coordinatorHandlers(f.session), "add_worker");
    const original = todoCreate.mcpAssign;
    let calls = 0;
    vi.spyOn(todoCreate, "mcpAssign").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error("second assignment refused");
      return original(...args);
    });

    const result = await addWorker({ agent_id: "worker", n: 2, assignments: ["a", "b"] }, extra());
    expect(result.isError).toBeUndefined();
    const workers = parseResult(result).workers as { agent_id: string; status: string }[];
    expect(workers.map((worker) => worker.status)).toEqual(["spawned", "failed"]);

    const rows = await newWorkers(f.s.taskId);
    expect(rows.map((row) => row.wire_name)).toEqual(["dev_2"]);
    const [row] = rows;
    if (!row) throw new Error("worker row missing");
    expect(
      await countCommitted(env, "todos", "task_id = $1 AND kind = 'assignment'", [f.s.taskId]),
    ).toBe(1);
    expect(
      await countCommitted(env, "pending_agent_inputs", "task_id = $1 AND target_agent_id = $2", [
        f.s.taskId,
        row.id,
      ]),
    ).toBe(1);
    expect(await countCommitted(env, "pending_agent_inputs", "task_id = $1", [f.s.taskId])).toBe(1);
    expect(
      await countCommitted(
        env,
        "task_effects",
        "task_id = $1 AND effect_kind = 'agent_spawn_request'",
        [f.s.taskId],
      ),
    ).toBe(1);
    expect(spawnedAgentIds()).toEqual([String(row.id)]);
  });

  it("commits a fenced assign to a dead worker without touching the runtime row", async () => {
    const f = await fixture();
    const assign = handler(todoHandlers(f.session), "assign");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR SHARE", [f.runtimeId]);
    const pending = assign({ agent_id: f.worker.wireName, content: "wake up" }, extra());
    try {
      expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);

      expect(
        await countCommitted(env, "pending_agent_inputs", "target_agent_id = $1", [f.worker.id]),
      ).toBe(1);
      expect(
        await countCommitted(
          env,
          "task_effects",
          "task_id = $1 AND effect_kind = 'agent_spawn_request' AND target = $2",
          [f.s.taskId, `${String(f.worker.id)}:0`],
        ),
      ).toBe(1);
      const fenced = fencedTransaction(actorLog);
      expect(fenced.some((query) => TASK_LOCK.test(query))).toBe(true);
      expect(fenced.some((query) => RUNTIME_LOCK.test(query))).toBe(false);

      await holder.query("SET LOCAL lock_timeout = '2s'");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.s.taskId]);
      await holder.query("COMMIT");
      const [settled] = await Promise.allSettled([pending]);
      expectNotDeadlock(settled);
      if (settled.status !== "fulfilled") throw settled.reason;
      expect(settled.value.isError).toBeUndefined();
      expect(parseResult(settled.value)).toMatchObject({ queued: true });
      expect(spawnedAgentIds()).toEqual([String(f.worker.id)]);
    } finally {
      await settleHolder(holder, pending);
    }
  });

  it("commits a fenced assign on a collab task and revives the dead worker after commit", async () => {
    const f = await fixture();
    await updateTaskPolicy(seed.db, f.s.taskId, { kind: "collab" });
    const assign = handler(todoHandlers(f.session), "assign");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR SHARE", [f.runtimeId]);
    const pending = assign({ agent_id: f.worker.wireName, content: "wake up" }, extra());
    try {
      // The fence committed the input and the durable revive owner; the only
      // thing waiting on the runtime row is the post-commit wake.
      expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);
      expect(
        await countCommitted(env, "pending_agent_inputs", "target_agent_id = $1", [f.worker.id]),
      ).toBe(1);
      expect(
        await countCommitted(
          env,
          "task_effects",
          "task_id = $1 AND effect_kind = 'db_repair' AND payload->>'repairKey' = $2 AND state IN ('pending', 'leased')",
          [f.s.taskId, `conversation_revive:${String(f.worker.id)}:0`],
        ),
      ).toBe(1);
      const fenced = fencedTransaction(actorLog);
      expect(fenced.some((query) => TASK_LOCK.test(query))).toBe(true);
      expect(fenced.some((query) => RUNTIME_LOCK.test(query))).toBe(false);

      await holder.query("SET LOCAL lock_timeout = '2s'");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.s.taskId]);
      await holder.query("COMMIT");
      const [settled] = await Promise.allSettled([pending]);
      expectNotDeadlock(settled);
      if (settled.status !== "fulfilled") throw settled.reason;
      expect(settled.value.isError).toBeUndefined();
      expect(parseResult(settled.value)).toMatchObject({ queued: true });
      await flushBackgroundWork();
      expect(spawnedAgentIds()).toEqual([String(f.worker.id)]);
      expect(
        await countCommitted(
          env,
          "task_effects",
          "task_id = $1 AND effect_kind = 'db_repair' AND payload->>'repairKey' = $2 AND state = 'succeeded'",
          [f.s.taskId, `conversation_revive:${String(f.worker.id)}:0`],
        ),
      ).toBe(1);
    } finally {
      await settleHolder(holder, pending);
    }
  });

  it("preserves a gave-up revive episode when a ready runtime receives another fenced assign", async () => {
    const f = await fixture();
    await updateTaskPolicy(seed.db, f.s.taskId, { kind: "collab" });
    await seed.db
      .update(runtimes)
      .set({ status: "disconnected" })
      .where(eq(runtimes.id, f.runtimeId));
    const assign = handler(todoHandlers(f.session), "assign");
    const repairKey = `conversation_revive:${String(f.worker.id)}:0`;
    const ownerWhere = "task_id = $1 AND effect_kind = 'db_repair' AND payload->>'repairKey' = $2";

    // No runtime can take the wake: the input queues, the owner stays pending.
    const first = await assign({ agent_id: f.worker.wireName, content: "first" }, extra());
    await flushBackgroundWork();
    expect(first.isError).toBeUndefined();
    expect(spawnedAgentIds()).toEqual([]);
    const [owner] = await env.readCommitted<{ id: string; state: string; attempts: number }>(
      `SELECT id, state, attempts FROM task_effects WHERE ${ownerWhere}`,
      [f.s.taskId, repairKey],
    );
    if (!owner) throw new Error("revive owner missing");
    expect(owner).toMatchObject({ state: "pending", attempts: 0 });

    // An episode beyond its 24h horizon settles without another business attempt.
    await connectTestRuntime(seed.db, f.runtimeId);
    await seed.query(
      `UPDATE runtimes SET connected_at = clock_timestamp() - interval '25 hours' WHERE id = $1`,
      [f.runtimeId],
    );
    await seed.query(
      `UPDATE task_effects SET attempts = 20, retry_attempts = 20,
      retry_first_failed_at = clock_timestamp() - interval '24 hours',
      retry_not_before = NULL, available_at = clock_timestamp() WHERE id = $1`,
      [owner.id],
    );
    const refusedRevive = vi.fn(() =>
      Promise.resolve({ outcome: "retryable" as const, error: "revive refused" }),
    );
    await runEffectSweep(sweeper.db, {
      effectIds: [owner.id],
      handlers: { ...EFFECT_HANDLERS, db_repair: refusedRevive },
    });
    expect(refusedRevive).not.toHaveBeenCalled();
    expect(
      await env.readCommitted("SELECT attempts FROM task_effects WHERE id = $1", [owner.id]),
    ).toEqual([{ attempts: 20 }]);
    expect(
      await countCommitted(env, "task_effects", "id = $1 AND state = 'dead'", [owner.id]),
    ).toBe(1);

    // Repeated same-generation demand preserves the gave-up owner and queued inputs.
    await seed.db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, f.runtimeId));
    const second = await assign({ agent_id: f.worker.wireName, content: "second" }, extra());
    expect(second.isError).toBeUndefined();
    expect(
      await countCommitted(env, "pending_agent_inputs", "target_agent_id = $1", [f.worker.id]),
    ).toBe(2);
    expect(spawnedAgentIds()).toEqual([]);
    expect(await countCommitted(env, "task_effects", ownerWhere, [f.s.taskId, repairKey])).toBe(1);
    expect(
      await countCommitted(
        env,
        "task_effects",
        "id = $1 AND state = 'dead' AND retry_gave_up_at IS NOT NULL",
        [owner.id],
      ),
    ).toBe(1);
  });

  it("dispatches nothing that a rolled-back retry attempt queued", async () => {
    const f = await fixture();
    const queueDepths: number[] = [];
    let attempts = 0;

    const result = await withRuntimeMcpMutationFence(actor.db, f.session, "assign", async (tx) => {
      attempts += 1;
      queueDepths.push(deferredPendingInputTargets.getStore()?.size ?? -1);
      const queued = await todoCreate.mcpAssign(tx, f.session, {
        agent_id: f.worker.wireName,
        content: `attempt ${String(attempts)}`,
      });
      queueDepths.push(deferredPendingInputTargets.getStore()?.size ?? -1);
      if (attempts === 1) {
        throw Object.assign(new Error("deadlock detected"), { code: "40P01", severity: "ERROR" });
      }
      return queued;
    });

    // Each attempt starts with an empty queue: the first attempt's target died
    // with its transaction instead of being checked for a row that never committed.
    expect(attempts).toBe(2);
    expect(queueDepths).toEqual([0, 1, 0, 1]);
    expect(result).toMatchObject({ queued: true });
    expect(
      await countCommitted(env, "pending_agent_inputs", "target_agent_id = $1", [f.worker.id]),
    ).toBe(1);
    expect(
      await countCommitted(
        env,
        "task_effects",
        "task_id = $1 AND effect_kind = 'agent_spawn_request' AND target = $2",
        [f.s.taskId, `${String(f.worker.id)}:0`],
      ),
    ).toBe(1);
    expect(spawnedAgentIds()).toEqual([String(f.worker.id)]);
  });

  it("locks the fork runtime before the task row and refuses a source that stopped being idle", async () => {
    const f = await fixture({ workerState: "idle" });
    const forkAgent = handler(coordinatorHandlers(f.session), "fork_agent");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR SHARE", [f.runtimeId]);
    const pending = forkAgent(
      { source_agent_id: f.worker.wireName, n: 1, assignments: ["fork it"] },
      extra(),
    );
    try {
      expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);
      const fenced = currentTransaction(actorLog);
      expect(fenced.some((query) => RUNTIME_LOCK.test(query))).toBe(true);
      expect(fenced.some((query) => TASK_LOCK.test(query))).toBe(false);

      // The source starts working while the fork waits for the runtime row; the
      // body reads it under its locks and refuses instead of forking a busy agent.
      await seed.db.update(agents).set({ state: "working" }).where(eq(agents.id, f.worker.id));
      await holder.query("COMMIT");

      const [settled] = await Promise.allSettled([pending]);
      expectNotDeadlock(settled);
      if (settled.status !== "fulfilled") throw settled.reason;
      expect(settled.value.isError).toBe(true);
      expect(parseResult(settled.value)).toEqual({
        error: "source agent must be idle to fork (or an eligible stopped worker)",
      });
      expect(await newWorkers(f.s.taskId)).toEqual([]);
      expect(spawnedAgentIds()).toEqual([]);
    } finally {
      await settleHolder(holder, pending);
    }
  });

  it("commits the fork before SpawnAgent so the capture signal takes its runtime lock", async () => {
    const f = await fixture({ workerState: "idle" });
    // This case exercises a live source, not the rested-source wake protocol.
    await seed.db.update(agents).set({ pid: 4242 }).where(eq(agents.id, f.worker.id));
    const forkAgent = handler(coordinatorHandlers(f.session), "fork_agent");

    interface SignalObservation {
      openActorTransactions: number;
      lockError: string | null;
      forkRows: number;
      todos: number;
      pendingInputs: number;
    }
    const observations: SignalObservation[] = [];
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      const command = args[1];
      if (command.type !== "SpawnAgent" || !command.forkFrom) return ack;
      const { attemptId } = command.forkFrom;
      const forkId = Number(command.agentId);
      const begins = actorLog.filter((query) => query === "begin").length;
      const ends = actorLog.filter((query) => query === "commit" || query === "rollback").length;
      // What the runtime's ForkContextCaptured handler does first: hold the
      // runtime row FOR SHARE. The lock timeout keeps a blocked handler from
      // hanging the spec.
      let lockError: string | null = null;
      await holder.query("BEGIN");
      try {
        await holder.query("SET LOCAL lock_timeout = '2s'");
        await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR SHARE", [f.runtimeId]);
      } catch (error) {
        lockError = error instanceof Error ? error.message : String(error);
      } finally {
        await holder.query("ROLLBACK");
      }
      observations.push({
        openActorTransactions: begins - ends,
        lockError,
        forkRows: await countCommitted(env, "agents", "id = $1", [forkId]),
        todos: await countCommitted(env, "todos", "target_agent_id = $1", [forkId]),
        pendingInputs: await countCommitted(env, "pending_agent_inputs", "target_agent_id = $1", [
          forkId,
        ]),
      });
      await completeForkContext(seed.db, f.runtimeId, {
        attemptId,
        agentId: forkId,
        error: lockError ?? undefined,
      });
      resolveForkContext(attemptId, forkId);
      return ack;
    });

    const result = await forkAgent(
      { source_agent_id: f.worker.wireName, n: 1, assignments: ["fork it"] },
      extra(),
    ).finally(() => vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand));

    expect(observations).toEqual([
      { openActorTransactions: 0, lockError: null, forkRows: 1, todos: 1, pendingInputs: 1 },
    ]);
    expect(result.isError).toBeUndefined();
    const forks = await newWorkers(f.s.taskId);
    expect(parseResult(result)).toEqual({
      forks: [{ agent_id: must(forks[0], "fork").wire_name, status: "spawned" }],
    });
    // Phase 1 locked the runtime ahead of the task row and inserted the fork.
    const fenced = fencedTransaction(actorLog);
    expect(fenced.some((query) => RUNTIME_LOCK.test(query))).toBe(true);
    expect(fenced.some((query) => query.includes(`insert into "agents"`))).toBe(true);
  });

  it("locks a goal-owned validator's runtime before the goal row for goalie request_validation", async () => {
    taskNumber += 1;
    const s = await scaffoldTask(seed.db, {
      taskStatus: "planning",
      coordinatorState: "idle",
      requirePlanApproval: true,
      withWorker: false,
      taskNumber,
      taskSlug: `spawn-lock-goal-${String(taskNumber)}`,
    });
    await updateTaskPolicy(seed.db, s.taskId, { kind: "goal" });
    const planId = ulid();
    await installExactCurrentPlanSnapshot(seed.db, {
      taskId: s.taskId,
      planId,
      content: "Goal plan",
      approvalStatus: "approved",
    });
    const goalRuntimeId = await insertRuntime(s.accountId, "goal");
    await seed.db
      .update(agents)
      .set({ runtimeId: goalRuntimeId })
      .where(eq(agents.id, s.coordinator.id));
    await releaseApprovedPlan(seed.db, { taskId: s.taskId });

    const childId = ulid();
    await createTaskWithLifecycle(seed.db, {
      task: withTaskExecutionPolicy({
        id: childId,
        projectId: s.projectId,
        ...(await fixtureCodePin(seed.db, s.projectId)),
        number: taskNumber + 5000,
        slug: `spawn-lock-goal-child-${String(taskNumber)}`,
        title: "Child",
        content: "Child",
        workflowId: s.workflowId,
        createdBy: s.userId,
        goalTaskId: s.taskId,
        parentTaskId: s.taskId,
        deliveryCode: "required",
        resultRequirement: "required",
      }),
      commandId: ulid(),
      ingress: "scheduler",
      receipt: { scope: "task", scopeId: childId },
    });
    await seed.db.update(tasks).set({ relatedTaskId: s.taskId }).where(eq(tasks.id, childId));
    await installLegacyTaskStatusPreset(seed.db, childId, "running");
    const submitted = await seedSubmittedGoalChildResult(seed.db, childId);
    const validatorRuntimeId = await insertRuntime(s.accountId, "validator");
    await createValidatorTopology(seed.db, s, { count: 1, runtimeIds: [validatorRuntimeId] });
    const session = buildMcpSession(s, "coordinator", {
      taskKind: "goal",
      isGoalie: true,
      scopeTaskId: s.taskId,
      runtimeId: goalRuntimeId,
    });
    const { server, handlers } = captureServer();
    registerGoalieTools(server, session, fencedRunner(actor.db, session));
    const requestValidation = handler(handlers, "request_validation");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM runtimes WHERE id = $1 FOR SHARE", [validatorRuntimeId]);
    const pending = requestValidation(
      { ref: submitted.attempt_ref, assignment: "Review child" },
      extra(),
    );
    try {
      expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);
      const fenced = currentTransaction(actorLog);
      expect(fenced.some((query) => RUNTIME_LOCK.test(query))).toBe(true);
      expect(fenced.some((query) => TASK_LOCK.test(query))).toBe(false);

      await holder.query("SET LOCAL lock_timeout = '2s'");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [s.taskId]);
      await holder.query("COMMIT");
      const [settled] = await Promise.allSettled([pending]);
      expectNotDeadlock(settled);
      if (settled.status !== "fulfilled") throw settled.reason;
      expect(settled.value.isError).toBeUndefined();
      expect(await countCommitted(env, "validation_rounds", "task_id = $1", [childId])).toBe(1);
    } finally {
      await settleHolder(holder, pending);
    }
  });

  it("re-locks a validator's new runtime before the task row when placement moves under the prelock", async () => {
    const f = await fixture();
    const runtimeB = await insertRuntime(f.s.accountId, "b");
    const topology = await createValidatorTopology(seed.db, f.s, {
      count: 1,
      runtimeIds: [f.runtimeId],
    });
    const validator = topology.validators[0]?.agent;
    if (!validator) throw new Error("validator missing");

    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.s.taskId]);
    const pending = withRuntimeMcpMutationFence(
      actor.db,
      f.session,
      "submit_plan",
      () => Promise.resolve("ok"),
      submissionValidatorPrelock(f.s.taskId),
    );
    try {
      expect(await env.waitUntilBlocked(actor)).toContain(holder.pid);
      const firstAttempt = currentTransaction(actorLog);
      expect(firstAttempt.filter((query) => RUNTIME_LOCK.test(query))).toHaveLength(1);
      expect(firstAttempt.filter((query) => TASK_LOCK.test(query))).toHaveLength(1);

      await holder.query("UPDATE agents SET runtime_id = $1 WHERE id = $2", [
        runtimeB,
        validator.id,
      ]);
      await holder.query("COMMIT");
      const [settled] = await Promise.allSettled([pending]);
      expectNotDeadlock(settled);
      expect(settled).toEqual({ status: "fulfilled", value: "ok" });

      // The retry holds both runtimes before it reaches for the task row.
      const retry = currentTransaction(actorLog);
      const runtimeLocks = retry.filter((query) => RUNTIME_LOCK.test(query));
      expect(runtimeLocks).toHaveLength(2);
      const firstTaskLock = retry.findIndex((query) => TASK_LOCK.test(query));
      const lastRuntimeLock =
        retry.length - 1 - [...retry].reverse().findIndex((query) => RUNTIME_LOCK.test(query));
      expect(firstTaskLock).toBeGreaterThan(-1);
      expect(lastRuntimeLock).toBeLessThan(firstTaskLock);
    } finally {
      await settleHolder(holder, pending);
    }
  });

  it("blocks a runtime placement move behind the fenced body and never widens its own set", async () => {
    const f = await fixture();
    taskNumber += 1;
    const goal = await scaffoldTask(seed.db, {
      withWorker: false,
      accountId: f.s.accountId,
      userId: f.s.userId,
      taskNumber,
      taskSlug: `spawn-lock-parent-${String(taskNumber)}`,
    });
    await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal" });
    await updateTaskPolicy(seed.db, f.s.taskId, { goalTaskId: goal.taskId });
    const runtimeB = await insertRuntime(f.s.accountId, "b");
    const topology = await createValidatorTopology(seed.db, f.s, {
      count: 1,
      runtimeIds: [f.runtimeId],
      state: "unknown",
    });
    const validator = topology.validators[0]?.agent;
    if (!validator) throw new Error("validator missing");

    const gate = barrier();
    const pending = withRuntimeMcpMutationFence(
      actor.db,
      f.session,
      "submit_plan",
      async () => {
        await gate.wait;
        return "held";
      },
      submissionValidatorPrelock(f.s.taskId),
    );
    // Goal row, then child row, both held while the body waits on the gate.
    await vi.waitFor(() => {
      const heldRows = currentTransaction(actorLog).filter((query) => TASK_LOCK.test(query));
      expect(heldRows.length).toBeGreaterThanOrEqual(2);
    });

    let move: Promise<unknown> = Promise.resolve();
    try {
      move = transitionAgentToLive(mover.db, {
        runtimeId: runtimeB,
        agentId: validator.id,
        expectedExecutionGeneration: validator.executionGeneration,
        values: { pid: null },
        capacity: { kind: "unreserved" },
      });
      expect(await env.waitUntilBlocked(mover)).toContain(actor.pid);
    } finally {
      gate.release();
    }
    const [fenced, moved] = await Promise.allSettled([pending, move]);
    expectNotDeadlock(fenced);
    expectNotDeadlock(moved);
    expect(fenced).toEqual({ status: "fulfilled", value: "held" });
    if (moved.status !== "fulfilled") throw moved.reason;
    expect(moved.value).toMatchObject({ id: validator.id, runtimeId: runtimeB });
    expect(currentTransaction(actorLog).filter((query) => RUNTIME_LOCK.test(query))).toHaveLength(
      1,
    );
  });

  it("publishes no frame and dispatches nothing when a fenced body rolls back an armed spawn", async () => {
    const f = await fixture();
    const frames: string[] = [];
    const ws = {
      readyState: 1,
      send: (text: string) => {
        frames.push(text);
      },
    } as unknown as WebSocket;
    const unsubscribe = registerUserSubscriber(
      { membershipId: ulid(), accountId: f.s.accountId, userId: f.s.userId },
      ws,
    );
    try {
      const [settled] = await Promise.allSettled([
        withRuntimeMcpMutationFence(actor.db, f.session, "assign", async (tx) => {
          await todoCreate.mcpAssign(tx, f.session, {
            agent_id: f.worker.wireName,
            content: "doomed",
          });
          throw new Error("body failed after arming");
        }),
      ]);
      expectNotDeadlock(settled);
      expect(settled.status).toBe("rejected");
      if (settled.status === "rejected") {
        expect((settled.reason as Error).message).toBe("body failed after arming");
      }
      expect(
        await countCommitted(env, "pending_agent_inputs", "target_agent_id = $1", [f.worker.id]),
      ).toBe(0);
      expect(
        await countCommitted(
          env,
          "task_effects",
          "task_id = $1 AND effect_kind = 'agent_spawn_request'",
          [f.s.taskId],
        ),
      ).toBe(0);
      expect(frames.filter((frame) => frame.includes("agents.live"))).toEqual([]);
      expect(spawnedAgentIds()).toEqual([]);
    } finally {
      unsubscribe();
    }
  });
});
