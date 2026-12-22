import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import {
  observeShortLockTimeout,
  installAgentErrorAudit,
  contentionAccounting,
  contentionRetryTime,
} from "../helpers/postgres-task-state";
import { runSendBoundary } from "../helpers/runtime-command-mocks";
import { taskEffects } from "@/server/db/schema";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { and, desc, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { JsonValue } from "@/lib/json-value";
import { setTestDb } from "@/server/db/client";
import { agents, events, projects, runtimes, todos } from "@/server/db/schema";
import { registerMcpTools } from "@/server/mcp/register-tools";
import {
  assertSessionConnectionFree,
  gateBeforeCommit,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import {
  connectTestRuntime,
  createTestRuntime,
  setRuntimeStateStream,
} from "../helpers/runtime-fixtures";

import { invalidationProgress } from "@/server/engine/agent-execution-repo";
import { settleLostRuntimeCommands } from "@/server/engine/lost-runtime-commands";
import { appendAndProjectAgentLifecycle } from "@/server/lifecycle/projector";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { CommandAckLostError } from "@/server/runtime/command-errors";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { handleRuntimeSignal } from "@/server/runtime/signals";
import { reconcileActiveAgents } from "@/server/task-state/seams/runtime-reconciliation";
import type { AppDb } from "@/server/db/client";
import {
  activeAgentsSignal,
  identifiedRuntimeSignal,
  TEST_STREAM_EPOCH,
  testSignalContext,
} from "../helpers/runtime-signal";
import { must } from "../helpers/assert";

import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { checkedSpyOn, acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

type Handler = (
  input: Record<string, JsonValue>,
) => Promise<{ content: { type: "text"; text: string }[]; isError?: true }>;

describePostgres("stop_agent commits before runtime ACK", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let actor: PostgresSession;
  let observer: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "stop-agent-ack", schema: { kind: "app" } });
    seed = await env.session("stop seeder");
    actor = await env.session("MCP stop");
    observer = await env.session("stop observer");
    setTestDb(actor.db);
  }, 180_000);
  beforeEach(() => {
    const runtimeFixture = currentRuntimeConnectionMock(runtimeConnection);
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(false);
    vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation(
      runtimeFixture.authorityForRuntime,
    );
    runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
  });
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  it("retries an ordinary before-mode stop after owner-row lock timeout without charging failure", async () => {
    const s = await scaffoldTask(seed.db, { coordinatorState: "working", workerState: "working" });
    if (!s.worker) throw new Error("missing worker");
    const agentId = s.worker.id;
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    await connectTestRuntime(seed.db, runtimeId);
    const incarnation = crypto.randomUUID();
    await seed.db
      .update(projects)
      .set({ memoryEnabled: false })
      .where(eq(projects.id, s.projectId));
    await seed.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: incarnation, pid: 123 })
      .where(eq(agents.id, agentId));
    const [effect] = await seed.db
      .insert(taskEffects)
      .values({
        id: ulid(),
        taskId: s.taskId,
        effectKind: "runtime_stop",
        target: String(agentId),
        agentId: String(agentId),
        runtimeId,
        executionGeneration: 0,
        spawnIncarnationId: incarnation,
        originCycle: 1,
        payload: { reason: "stop contention proof" },
      })
      .returning();
    if (!effect) throw new Error("missing stop effect");
    const worker = await env.session("contended stop worker");
    const holder = await env.session("contended stop holder");
    const audit = await installAgentErrorAudit(seed, s.taskId, agentId);
    const observed = await observeShortLockTimeout(worker.db.$client);
    const baseline = await contentionAccounting(seed, effect.id, agentId);
    let sends = 0;
    let locked = false;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      if (!locked && args[1].type === "StopAgent") {
        expect(args[5]).toBeTypeOf("function");
        expect(args[6]).toBeUndefined();
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM agents WHERE id=$1 FOR UPDATE", [agentId]);
        locked = true;
      }
      await runSendBoundary(args);
      sends += 1;
      return {
        v: (await import("@/server/runtime/protocol")).RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "stop-proof",
        accepted: true,
      };
    });
    let sweep: ReturnType<typeof runEffectSweep> | undefined;
    try {
      sweep = runEffectSweep(worker.db, { effectIds: [effect.id] });
      const drained = Promise.allSettled([sweep]);
      await env.waitUntilBlocked(worker, { operation: sweep });
      expect(await sweep).toMatchObject({ claimed: 1, failed: 0, ambiguous: 0 });
      await drained;
      expect(observed.timeouts().some((query) => query.sql.includes("agents"))).toBe(true);
      const [pending] = await seed.db
        .select()
        .from(taskEffects)
        .where(eq(taskEffects.id, effect.id));
      expect(pending).toMatchObject({ state: "pending", dispatchedAt: null });
      expect(pending?.availableAt.getTime()).toBeGreaterThan(effect.availableAt.getTime());
      expect(await contentionAccounting(seed, effect.id, agentId)).toEqual(baseline);
      expect(sends).toBe(0);
      await audit.assertClean(env);
      await holder.query("ROLLBACK");
      await runEffectSweep(worker.db, {
        effectIds: [effect.id],
        now: await contentionRetryTime(seed, effect.id),
      });
      const [done] = await seed.db.select().from(taskEffects).where(eq(taskEffects.id, effect.id));
      expect(done).toMatchObject({ state: "succeeded" });
      expect(sends).toBe(1); // Ordinary stops settle from the exact accepted StopAgent ACK.
      await audit.assertClean(env);
    } finally {
      await holder.query("ROLLBACK");
      await Promise.allSettled([sweep]);
      await observed.restore();
      await audit.drop();
      await Promise.all([worker.end(), holder.end()]);
      vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
    }
  });

  it.each([
    { state: "errored" as const, lost: false, takeover: null },
    { state: "working" as const, lost: false, takeover: null },
    { state: "errored" as const, lost: true, takeover: null },
    { state: "working" as const, lost: true, takeover: null },
    { state: "working" as const, lost: true, takeover: "generation" },
    { state: "working" as const, lost: true, takeover: "incarnation" },
    { state: "errored" as const, lost: false, takeover: "generation" },
    { state: "working" as const, lost: false, takeover: "incarnation" },
  ])(
    "leaves locks available for $state, lost=$lost, takeover=$takeover",
    async ({ state, lost, takeover }) => {
      const s = await scaffoldTask(seed.db, { coordinatorState: "working", workerState: state });
      const worker = s.worker;
      if (!worker) throw new Error("missing worker");
      const runtime = await createTestRuntime(seed.db, {
        accountId: s.accountId,
      });
      await connectTestRuntime(seed.db, runtime.runtimeId);
      await seed.db
        .update(projects)
        .set({ memoryEnabled: false })
        .where(eq(projects.id, s.projectId));
      const incarnation = crypto.randomUUID();
      await seed.db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId, pid: 123, turnIncarnationId: incarnation })
        .where(eq(agents.id, worker.id));
      await seed.db
        .update(agents)
        .set({ runtimeId: runtime.runtimeId })
        .where(eq(agents.id, s.coordinator.id));
      const todoId = ulid();
      await seed.db.insert(todos).values({
        id: todoId,
        taskId: s.taskId,
        seq: 1,
        content: "Assigned work",
        kind: "assignment",
        targetType: "agent",
        targetAgentId: worker.id,
        createdByAgentId: s.coordinator.id,
      });
      const questionId = ulid();
      await seed.db.insert(todos).values({
        id: questionId,
        taskId: s.taskId,
        seq: 2,
        content: "Worker question",
        kind: "question",
        targetType: "agent",
        targetAgentId: s.coordinator.id,
        createdByAgentId: worker.id,
      });
      const handlers = new Map<string, Handler>();
      // eslint-disable-next-line @typescript-eslint/no-restricted-types -- registration-only SDK double.
      const server = {
        registerTool(name: string, _config: object, handler: Handler) {
          handlers.set(name, handler);
          return {};
        },
        // eslint-disable-next-line @typescript-eslint/no-restricted-types -- SDK registration-only double.
      } as unknown as McpServer;
      await registerMcpTools(
        server,
        actor.db,
        buildMcpSession(s, "coordinator", { runtimeId: runtime.runtimeId }),
      );
      const handler = handlers.get("stop_agent");
      if (!handler) throw new Error("stop_agent not registered");
      const sent = barrier();
      const ack = barrier();
      vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
        if (args[1].type === "StopAgent") {
          sent.release();
          await ack.wait;
          if (lost) throw new Error("command ACK timeout");
        }
        return acceptRuntimeCommand(...args);
      });
      const stopping = handler({ agent_id: worker.wireName });
      try {
        await sent.wait;
        await assertSessionConnectionFree(actor);
        const visible = await env.readCommitted<{
          state: string;
          stop_reason: string | null;
          shutdown: boolean;
        }>(
          "SELECT state, stop_reason, shutdown_requested_at IS NOT NULL AS shutdown FROM agents WHERE id=$1",
          [worker.id],
        );
        expect(visible[0]).toMatchObject(
          state === "errored" ? { state: "unknown", stop_reason: "retired" } : { shutdown: true },
        );
        await observer.query("BEGIN");
        await observer.query("SELECT id FROM tasks WHERE id=$1 FOR UPDATE NOWAIT", [s.taskId]);
        await observer.query("SELECT id FROM agents WHERE id=$1 FOR UPDATE NOWAIT", [worker.id]);
        await observer.query("COMMIT");
        if (takeover) {
          await observer.db
            .update(agents)
            .set({
              executionGeneration: takeover === "generation" ? 1 : 0,
              turnIncarnationId: crypto.randomUUID(),
              state: "working",
              pid: 456,
              intentionalStopAt: null,
              stopReason: null,
              // A newer owner's shutdown marker cannot authorize the old call to release its work.
              shutdownRequestedAt: new Date(),
              dreamingQueuedAt: null,
            })
            .where(eq(agents.id, worker.id));
        }
        ack.release();
        const result = await stopping;
        if (lost && state === "working") {
          expect(result.isError).toBe(true);
          expect(result.content[0]?.text).toBe("error: Internal server error");
        } else {
          expect(result.isError).toBeUndefined();
          expect(result.content[0]?.text).toBe(
            state === "errored"
              ? `retired ${worker.wireName} (it had no process)`
              : `stopped ${worker.wireName}`,
          );
        }
        expect((await actor.query("SELECT 1 AS alive"))[0]).toEqual({ alive: 1 });
        const [work] = await observer.db.select().from(todos).where(eq(todos.id, todoId));
        expect(work?.completed).toBe(takeover === null);
        const [question] = await observer.db.select().from(todos).where(eq(todos.id, questionId));
        expect(question?.completed).toBe(takeover === null);
        if (lost && state === "working" && takeover === null) {
          const [admitted] = await observer.db
            .select()
            .from(agents)
            .where(eq(agents.id, worker.id));
          expect(admitted?.shutdownRequestedAt).not.toBeNull();
          expect(work?.resolution).toBe("cancelled: stop_agent from coordinator");
          expect(question?.resolution).toBe("cancelled: stop_agent from coordinator");
        }
        if (takeover) {
          const [replacement] = await observer.db
            .select()
            .from(agents)
            .where(eq(agents.id, worker.id));
          expect(replacement?.state).toBe("working");
          expect(replacement?.pid).toBe(456);
        }
      } finally {
        ack.release();
        await stopping;
      }
    },
  );
});

describePostgres("invalidation StopAgent proof under concurrent exit and reconnect", () => {
  let env: PostgresTestEnv;
  let actor: PostgresSession;
  let observer: PostgresSession;
  let holder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "invalidation-stop-proof",
      schema: { kind: "app" },
    });
    actor = await env.session("invalidation dispatcher and backstop");
    observer = await env.session("invalidation runtime evidence");
    holder = await env.session("invalidation lock holder");
    setTestDb(observer.db);
  }, 180_000);

  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function fixture() {
    const s = await scaffoldTask(holder.db, {
      coordinatorState: "working",
      workerState: "working",
    });
    const worker = must(s.worker, "missing worker");
    const { runtimeId } = await createTestRuntime(holder.db, { accountId: s.accountId });
    const authority = sessionAuthority(runtimeId, crypto.randomUUID(), 1);
    await connectTestRuntime(holder.db, runtimeId, { session: authority });
    await setRuntimeStateStream(holder.db, runtimeId, { epoch: TEST_STREAM_EPOCH, sequence: 0 });
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(false);
    vi.mocked(runtimeConnection.authorityForRuntime).mockReturnValue(authority);
    const incarnation = crypto.randomUUID();
    const path = "/worktrees/invalidated";
    await holder.db
      .update(agents)
      .set({
        runtimeId,
        state: "errored",
        pid: null,
        errorType: "execution_repo_invalidated",
        stopReason: "execution_repo_invalidated",
        executionGeneration: 1,
        turnIncarnationId: incarnation,
        worktreePath: path,
        sessionId: "retained-session",
      })
      .where(eq(agents.id, worker.id));
    const id = ulid();
    const effect = must(
      (
        await holder.db
          .insert(taskEffects)
          .values({
            id,
            taskId: s.taskId,
            effectKind: "runtime_stop",
            target: String(worker.id),
            agentId: String(worker.id),
            runtimeId,
            executionGeneration: 0,
            spawnIncarnationId: incarnation,
            originCycle: 1,
            payload: {
              reason: "execution_repo_invalidated",
              executionInvalidationCleanup: {
                supersedingExecutionGeneration: 1,
                worktreePath: path,
                repoUrl: null,
                purgeSession: true,
              },
            },
          })
          .returning()
      )[0],
      "missing invalidation stop",
    );
    const read = async () =>
      must(
        (await holder.db.select().from(taskEffects).where(eq(taskEffects.id, id)))[0],
        "missing stop",
      );
    const owner = async () =>
      must(
        (await holder.db.select().from(agents).where(eq(agents.id, worker.id)))[0],
        "missing invalidated agent",
      );
    const sweep = (now?: Date) => runEffectSweep(actor.db, { effectIds: [id], now });
    const retry = async () => sweep(await contentionRetryTime(holder, id));
    const snapshot = (db: AppDb = observer.db, session = authority) =>
      reconcileActiveAgents(db, {
        runtimeId,
        authority: session,
        signal: activeAgentsSignal(
          [
            {
              agentId: String(worker.id),
              state: "working",
              pid: 4242,
              turnEpoch: 0,
              executionGeneration: 1,
              spawnIncarnationId: incarnation,
            },
          ],
          session.connectionId,
        ),
        // The pathless snapshot contributes listing evidence, not another cleanup worker.
        refireExecutionInvalidationFence: () => Promise.resolve(),
      });
    const listing = async () =>
      must(
        (
          await holder.db
            .select()
            .from(events)
            .where(
              and(
                eq(events.taskId, s.taskId),
                eq(events.lifecycleAgentId, worker.id),
                eq(events.eventType, "AgentLifecycleReconciled"),
              ),
            )
            .orderBy(desc(events.id))
            .limit(1)
        )[0],
        "snapshot did not journal the process listing",
      );
    const exit = () =>
      handleRuntimeSignal(
        identifiedRuntimeSignal({
          type: "AgentExited",
          agentId: String(worker.id),
          executionGeneration: 1,
          spawnIncarnationId: incarnation,
          exitCode: 0,
          signal: null,
          exitReason: "stopped",
        }),
        testSignalContext({
          runtimeId,
          connectionId: authority.connectionId,
          sessionAuthority: authority,
          signalId: crypto.randomUUID(),
          deferReceiptEffects: true,
        }),
      );
    const legacyExit = async () => {
      const current = await owner();
      return observer.db.transaction((tx) =>
        appendAndProjectAgentLifecycle(tx, {
          taskId: s.taskId,
          agentId: worker.id,
          dedupeKey: ulid(),
          source: "runtime",
          previousLifecycleEventId: current.lastLifecycleEventId,
          preclassifiedObsoleteReason: "execution_repository_invalidated",
          payload: {
            type: "AgentLifecycleExited",
            agentId: worker.id,
            runtimeId,
            executionGeneration: 1,
            spawnIncarnationId: incarnation,
            exitCode: 0,
            signal: null,
            reason: "stopped",
          },
        }),
      );
    };
    return {
      ...s,
      worker,
      runtimeId,
      authority,
      incarnation,
      path,
      effect,
      read,
      owner,
      sweep,
      retry,
      snapshot,
      listing,
      exit,
      legacyExit,
    };
  }

  type WireArgs = Parameters<typeof sendRuntimeCommand>;

  function transport({
    before,
    after,
  }: {
    before?: (args: WireArgs) => Promise<void>;
    after?: (args: WireArgs) => void | Promise<void>;
  } = {}) {
    const sent: { type: WireArgs[1]["type"]; id: string | undefined; command: WireArgs[1] }[] = [];
    runtimeCommand.mockReset().mockImplementation(async (...args) => {
      await before?.(args);
      await runSendBoundary(args, () => {
        sent.push({ type: args[1].type, id: args[4], command: args[1] });
      });
      await after?.(args);
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: args[4] ?? "test",
        accepted: true,
      };
    });
    return { sent, types: () => sent.map(({ type }) => type) };
  }

  function loseStopAck(args: WireArgs) {
    throw new CommandAckLostError({
      runtimeId: args[0],
      commandId: args[4] ?? "test",
      commandType: "StopAgent",
      dispatchedAt: new Date(),
      message: "lost invalidation stop ACK",
    });
  }

  function reach<T>(entered: Promise<void>, sweep: Promise<T>) {
    return Promise.race([
      entered,
      sweep.then(() => {
        throw new Error("stop sweep settled before reaching its gate");
      }),
    ]);
  }

  type Fixture = Awaited<ReturnType<typeof fixture>>;

  async function verifyFreshStop(
    f: Fixture,
    wire: ReturnType<typeof transport>,
    listingId: string,
  ) {
    const count = wire.sent.length;
    expect(await f.retry()).toMatchObject({ claimed: 1, completed: 1 });
    expect(wire.types().slice(count)).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
    expect(wire.sent[count]?.id).not.toBe(wire.sent[0]?.id);
    expect(wire.sent[count]?.id).toContain(listingId);
    expect(wire.sent[count]?.command).toMatchObject({
      expectedExecutionGeneration: 1,
      expectedSpawnIncarnationId: f.incarnation,
    });
    expect((await f.read()).state).toBe("succeeded");
    expect(await f.owner()).toMatchObject({ worktreePath: "", sessionId: null });
  }

  it.each(["exit_first", "ack_first"] as const)(
    "preserves the newest exact exit proof while racing the live ACK, %s",
    async (order) => {
      const f = await fixture();
      const dispatched = barrier();
      const ack = barrier();
      const wire = transport({
        after: async ([, command]) => {
          if (command.type === "StopAgent") {
            dispatched.release();
            await ack.wait;
          }
        },
      });
      const stopping = f.sweep();
      const drained = Promise.allSettled([stopping]);
      let exiting: ReturnType<typeof f.exit> | undefined;
      try {
        await reach(dispatched.wait, stopping);
        expect(await f.snapshot()).toMatchObject({ accepted: true });
        const listing = await f.listing();
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM task_effects WHERE id = $1 FOR UPDATE", [f.effect.id]);
        const startExit = async () => {
          exiting = f.exit();
          void Promise.allSettled([exiting]);
          expect(await env.waitUntilBlocked(observer, { operation: exiting })).not.toHaveLength(0);
        };
        const releaseAck = async () => {
          ack.release();
          expect(await env.waitUntilBlocked(actor, { operation: stopping })).not.toHaveLength(0);
        };
        if (order === "exit_first") {
          await startExit();
          await releaseAck();
        } else {
          await releaseAck();
          await startExit();
        }
        await env.waitUntilBlockedBy([actor, observer], holder);
        await holder.query("COMMIT");
        await exiting;
        await stopping;
        expect(wire.types()).toEqual(["StopAgent"]);
        expect(await f.read()).toMatchObject({
          state: "pending",
          result: { invalidation: { stopAccepted: true, stopListingId: listing.id } },
        });
        expect(await f.retry()).toMatchObject({ claimed: 1, completed: 1 });
        expect(wire.types()).toEqual(["StopAgent", "RemoveWorktree", "PurgeAgentSession"]);
        expect((await f.read()).state).toBe("succeeded");
      } finally {
        await holder.query("ROLLBACK");
        ack.release();
        await drained;
        await Promise.allSettled([exiting]);
      }
    },
  );

  it.each(["before RemoveWorktree", "before settlement"] as const)(
    "requires a fresh StopAgent when a snapshot commits %s",
    async (when) => {
      const f = await fixture();
      const reached = barrier();
      const proceed = barrier();
      let gated = false;
      const gate = async () => {
        if (gated) return;
        gated = true;
        reached.release();
        await proceed.wait;
      };
      const wire = transport({
        before: async ([, command]) => {
          if (when === "before RemoveWorktree" && command.type === "RemoveWorktree") await gate();
        },
        after: async ([, command]) => {
          if (when === "before settlement" && command.type === "PurgeAgentSession") await gate();
        },
      });
      const stopping = f.sweep();
      const drained = Promise.allSettled([stopping]);
      try {
        await reach(reached.wait, stopping);
        expect(await f.read()).toMatchObject({
          state: "leased",
          result: { invalidation: { stopAccepted: true, stopListingId: null } },
        });
        expect(await f.snapshot()).toMatchObject({ accepted: true });
        const listing = await f.listing();
        proceed.release();
        await stopping;
        expect(wire.types()).toEqual(
          when === "before RemoveWorktree"
            ? ["StopAgent"]
            : ["StopAgent", "RemoveWorktree", "PurgeAgentSession"],
        );
        expect((await f.read()).state).toBe("pending");
        expect(await f.owner()).toMatchObject({
          worktreePath: f.path,
          sessionId: "retained-session",
        });
        await verifyFreshStop(f, wire, listing.id);
        if (when === "before settlement") {
          expect(wire.sent[4]).toEqual(wire.sent[1]);
          expect(wire.sent[5]).toEqual(wire.sent[2]);
        }
      } finally {
        proceed.release();
        await drained;
      }
    },
  );

  it("does not stamp an ACK after a newer connection commits its snapshot", async () => {
    const f = await fixture();
    const dispatched = barrier();
    const ack = barrier();
    const wire = transport({
      after: async ([, command]) => {
        if (command.type === "StopAgent" && wire.sent.length === 1) {
          dispatched.release();
          await ack.wait;
        }
      },
    });
    const stopping = f.sweep();
    const drained = Promise.allSettled([stopping]);
    const snapshotCommit = gateBeforeCommit(observer);
    let snapshot: ReturnType<typeof f.snapshot> | undefined;
    try {
      await reach(dispatched.wait, stopping);
      const next = sessionAuthority(f.runtimeId, crypto.randomUUID(), 2);
      await holder.db.transaction(async (tx) => {
        await lockRuntimeAuthorityGates(tx, [f.runtimeId], "update");
        await tx
          .update(runtimes)
          .set({
            activeConnectionId: next.connectionId,
            activeConnectionSeq: next.activeConnectionSeq,
          })
          .where(eq(runtimes.id, f.runtimeId));
      });
      snapshot = f.snapshot(snapshotCommit.db, next);
      void Promise.allSettled([snapshot]);
      await reach(snapshotCommit.entered, snapshot);
      expect(invalidationProgress(await f.read())?.stopAccepted).toBeUndefined();
      snapshotCommit.release();
      expect(await snapshot).toMatchObject({ accepted: true });
      const listing = await f.listing();
      ack.release();
      await stopping;
      expect(wire.types()).toEqual(["StopAgent"]);
      expect((await f.read()).state).toBe("pending");
      expect(invalidationProgress(await f.read())?.stopAccepted).toBeUndefined();
      expect(invalidationProgress(await f.read())?.stopListingId).toBeUndefined();
      runtimeConnection.markRuntimeReady(f.runtimeId, next.connectionId, next.activeConnectionSeq);
      vi.mocked(runtimeConnection.authorityForRuntime).mockReturnValue(next);
      await verifyFreshStop(f, wire, listing.id);
    } finally {
      snapshotCommit.release();
      ack.release();
      await Promise.allSettled([snapshot, drained]);
    }
  });

  it.each(["snapshot_first", "backstop_first"] as const)(
    "binds an unstamped ambiguous stop to journal evidence at the backstop lock, %s",
    async (order) => {
      const f = await fixture();
      const wire = transport({
        after: (args) => {
          if (args[1].type === "StopAgent" && wire.sent.length === 1) loseStopAck(args);
        },
      });
      expect(await f.sweep()).toMatchObject({ claimed: 1, ambiguous: 1 });
      const { event: exit } = await f.legacyExit();
      expect(invalidationProgress(await f.read())?.stopAccepted).toBeUndefined();
      await holder.query("BEGIN");
      await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [f.taskId]);
      let recovering: ReturnType<typeof settleLostRuntimeCommands> | undefined;
      let snapshot: ReturnType<typeof f.snapshot> | undefined;
      const startBackstop = async () => {
        recovering = settleLostRuntimeCommands(actor.db, { effectId: f.effect.id, limit: 1 });
        void Promise.allSettled([recovering]);
        expect(await env.waitUntilBlocked(actor, { operation: recovering })).not.toHaveLength(0);
      };
      const startSnapshot = async () => {
        snapshot = f.snapshot();
        void Promise.allSettled([snapshot]);
        expect(await env.waitUntilBlocked(observer, { operation: snapshot })).not.toHaveLength(0);
      };
      try {
        if (order === "snapshot_first") {
          await startSnapshot();
          await startBackstop();
        } else {
          await startBackstop();
          await startSnapshot();
        }
        await env.waitUntilBlockedBy([actor, observer], holder);
        expect((await f.read()).state).toBe("ambiguous");
        await holder.query("COMMIT");
        expect(await recovering).toBe(1);
        expect(await snapshot).toMatchObject({ accepted: true });
        const listing = await f.listing();
        expect(listing.id > exit.id).toBe(true);
        const row = await f.read();
        expect(row.state).toBe("pending");
        expect(invalidationProgress(row)?.stopAccepted).toBe(
          order === "backstop_first" ? true : undefined,
        );
        expect(invalidationProgress(row)?.stopListingId).toBe(
          order === "backstop_first" ? null : undefined,
        );
        await verifyFreshStop(f, wire, listing.id);
      } finally {
        await holder.query("ROLLBACK");
        await Promise.allSettled([recovering, snapshot]);
      }
    },
  );

  it("rejects cleanup when a snapshot waited behind the StopAgent dispatch and lists the process", async () => {
    const f = await fixture();
    const dispatchGate = 7948271;
    await holder.query(`CREATE FUNCTION hold_invalidation_send() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${f.effect.id}' AND NEW.attempt_state = 'dispatched'
           AND OLD.attempt_state IS DISTINCT FROM NEW.attempt_state THEN
          PERFORM pg_advisory_xact_lock(${dispatchGate});
        END IF;
        RETURN NEW;
      END $$`);
    await holder.query(`CREATE TRIGGER hold_invalidation_send BEFORE UPDATE ON task_effects
      FOR EACH ROW EXECUTE FUNCTION hold_invalidation_send()`);
    const ack = barrier();
    const dispatched = barrier();
    const wire = transport({
      after: async ([, command]) => {
        if (command.type === "StopAgent" && wire.sent.length === 1) {
          dispatched.release();
          await ack.wait;
        }
      },
    });
    let stopping: ReturnType<typeof f.sweep> | undefined;
    let snapshot: ReturnType<typeof f.snapshot> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock($1)", [dispatchGate]);
      stopping = f.sweep();
      void Promise.allSettled([stopping]);
      expect(await env.waitUntilBlocked(actor, { operation: stopping })).toContain(holder.pid);
      snapshot = f.snapshot();
      void Promise.allSettled([snapshot]);
      expect(await env.waitUntilBlocked(observer, { operation: snapshot })).toContain(actor.pid);
      expect(wire.types()).toEqual([]);
      expect((await f.read()).dispatchedAt).toBeNull();
      await holder.query("COMMIT");
      await reach(dispatched.wait, stopping);
      expect(await snapshot).toMatchObject({ accepted: true });
      const listing = await f.listing();
      expect(invalidationProgress(await f.read())?.dispatchedListingId).toBeNull();
      ack.release();
      await stopping;
      expect(wire.types()).toEqual(["StopAgent"]);
      expect((await f.read()).state).toBe("pending");
      await verifyFreshStop(f, wire, listing.id);
    } finally {
      await holder.query("ROLLBACK");
      ack.release();
      await Promise.allSettled([snapshot, stopping]);
      await holder.query("DROP TRIGGER hold_invalidation_send ON task_effects");
      await holder.query("DROP FUNCTION hold_invalidation_send()");
    }
  });
});
