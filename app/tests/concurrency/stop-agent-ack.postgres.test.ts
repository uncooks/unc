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
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import type { JsonValue } from "@/lib/json-value";
import { setTestDb } from "@/server/db/client";
import { agents, projects, todos } from "@/server/db/schema";
import { registerMcpTools } from "@/server/mcp/register-tools";
import {
  assertSessionConnectionFree,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";
import { scaffoldTask, buildMcpSession } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";

import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { checkedSpyOn, acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

type Handler = (input: Record<string, JsonValue>) => Promise<{
  content: { type: "text"; text: string }[];
  isError?: true;
  _meta?: { "unc/refusal"?: boolean };
}>;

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
    { state: "working" as const, lost: "disconnect" as const, takeover: null },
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
        undefined,
        { coordinationClient: "workers" },
      );
      const handler = handlers.get("stop_agent");
      if (!handler) throw new Error("stop_agent not registered");
      if (lost === "disconnect") {
        // Durable runtime presence admits the stop. Losing the live connection
        // before send makes the command outcome unknown, not a clean refusal.
        vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(false);
        const result = await handler({ agent_id: worker.wireName });
        expect(result).toMatchObject({
          isError: true,
          content: [{ type: "text", text: "error: target runtime not connected" }],
        });
        expect(result._meta?.["unc/refusal"]).toBeUndefined();
        expect(
          await env.readCommitted(
            "SELECT shutdown_requested_at IS NOT NULL AS shutdown FROM agents WHERE id=$1",
            [worker.id],
          ),
        ).toEqual([{ shutdown: true }]);
        expect(runtimeCommand).not.toHaveBeenCalled();
        return;
      }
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
          expect(result._meta?.["unc/refusal"]).toBeUndefined();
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
