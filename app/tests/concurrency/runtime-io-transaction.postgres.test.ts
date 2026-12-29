import { seedSlackIntegration } from "../helpers/slack";
import { createFakeSlackClient } from "../helpers/fake-slack";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { materializationOf } from "../helpers/runtime-materialization";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { setTestDb } from "@/server/db/client";
import { agents, runtimes, todos, pendingAgentInputs, taskChannels } from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { mcpCompleteTodo, mcpCreateTodo } from "@/server/engine/todos";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { withCommitClaimGate } from "@/server/mcp/commit-claim-gate";
import { handleMcpRequest } from "@/server/mcp/handler";
import { withRuntimeMcpMutationFence, type FencedMutation } from "@/server/mcp/mutation-authority";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import {
  assertSessionConnectionFree,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";

vi.mock("@/server/runtime/connection", async (original) => ({
  ...(await original<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
}));
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

const HEAD = "a".repeat(40);
const ack = (dirty = false) => ({
  v: RUNTIME_PROTOCOL_VERSION,
  kind: "commandAck" as const,
  commandId: ulid(),
  accepted: true,
  result: {
    gitBacked: true,
    head: HEAD,
    dirty,
    changedCount: dirty ? 1 : 0,
    changedPaths: dirty ? ["test.ts"] : [],
  },
});

interface ToolResponse {
  result?: { isError?: boolean; content: { type: string; text: string }[] };
  error?: { message: string };
}
async function callTool(
  token: string,
  name: string,
  args: Record<string, string | number | boolean>,
): Promise<ToolResponse> {
  const response = await handleMcpRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${token}`,
        "mcp-protocol-version": "2024-11-05",
        ...(name === "complete_todo" || name === "get_todo" ? { "x-unc-client": "todos" } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
  return response.json() as Promise<ToolResponse>;
}

describePostgres("runtime I/O commits before external waits", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let actor: PostgresSession;
  let other: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "runtime-io-tx", schema: { kind: "app" } });
    seed = await env.session("runtime-io seed");
    actor = await env.session("runtime-io actor");
    other = await env.session("runtime-io other actor");
  }, 180_000);
  beforeEach(() => {
    vi.mocked(sendRuntimeCommand).mockReset();
    setTestDb(actor.db);
  });
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function fixture() {
    const s = await scaffoldTask(seed.db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "working",
    });
    const { runtimeId } = await createTestRuntime(seed.db, {
      accountId: s.accountId,
    });
    const incarnation = crypto.randomUUID();
    await seed.db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: "runtime-io",
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, runtimeId));
    await seed.db
      .update(agents)
      .set({ runtimeId, turnIncarnationId: incarnation, executionGeneration: 7 })
      .where(eq(agents.id, s.coordinator.id));
    const session = buildMcpSession(s, "coordinator", { runtimeId, executionGeneration: 7 });
    const todo = await mcpCreateTodo(seed.db, session, { content: "Incident completion" });
    const token = await signMcpJwt(
      {
        sub: s.coordinator.wireName,
        task: formatTaskSessionClaimForTest(s.taskNumber),
        projectId: s.projectId,
        role: "coordinator",
        executionGeneration: 7,
      },
      getMcpJwtSecret(),
    );
    return { s, session, todo, token, runtimeId, incarnation };
  }

  it("(b) complete_todo holds no transaction across a delayed ACK", async () => {
    const f = await fixture();
    const entered = barrier();
    const releaseAck = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (_id, command) => {
      assertRuntimeIoOutsideTransaction(command.type);
      expect(command).toEqual({
        type: "WorktreeStatus",
        agentId: String(f.session.agentId),
        expectedExecutionGeneration: 7,
        expectedSpawnIncarnationId: f.incarnation,
      });
      entered.release();
      await releaseAck.wait;
      return ack();
    });
    const request = callTool(f.token, "complete_todo", { id: f.todo.id, commit_sha: HEAD });
    try {
      await Promise.race([
        entered.wait,
        request.then((result) => {
          throw new Error(`tool returned before ACK: ${JSON.stringify(result)}`);
        }),
      ]);
      await assertSessionConnectionFree(actor);
      for (let sample = 0; sample < 3; sample++) {
        await seed.query("SELECT pg_sleep(0.15)");
        const activity = await env.readCommitted<{ pid: number; state: string }>(
          "SELECT pid, state FROM pg_stat_activity WHERE datname = $1 AND state LIKE 'idle in transaction%'",
          [env.database],
        );
        expect(activity).toEqual([]);
      }
      const before = await env.readCommitted<{ completed: boolean }>(
        "SELECT completed FROM todos WHERE id = $1",
        [f.todo.todoId],
      );
      expect(before[0]?.completed).toBe(false);
      releaseAck.release();
      const response = await request;
      expect(response.error).toBeUndefined();
      expect(response.result?.isError, JSON.stringify(response)).not.toBe(true);
      expect(response.result?.content[0]?.text).toBe("ok");
      expect(
        await env.readCommitted("SELECT completed FROM todos WHERE id = $1", [f.todo.todoId]),
      ).toEqual([{ completed: true }]);
    } finally {
      releaseAck.release();
      await request;
    }
  });

  it("a transaction held across the wait fails the connection check", async () => {
    const entered = barrier();
    const release = barrier();
    const held = actor.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1`);
      entered.release();
      await release.wait;
    });
    try {
      await entered.wait;
      await expect(assertSessionConnectionFree(actor, { timeoutMs: 300 })).rejects.toThrow(
        /a transaction is open across the external wait/,
      );
      expect(
        await env.readCommitted(
          "SELECT pid FROM pg_stat_activity WHERE datname = $1 AND application_name = $2 AND state LIKE 'idle in transaction%'",
          [env.database, actor.applicationName],
        ),
      ).toHaveLength(1);
    } finally {
      release.release();
      await held;
    }
    await assertSessionConnectionFree(actor);
  });

  it("(a) get_todo commits claimed-answer consumption before descriptor processing", async () => {
    const f = await fixture();
    const attempt = crypto.randomUUID();
    await seed.db
      .update(todos)
      .set({
        kind: "question",
        completed: true,
        completedAt: new Date(),
        content: "Question ".repeat(80),
        resolution: "Answer ".repeat(100),
      })
      .where(eq(todos.id, f.todo.todoId));
    const inputId = ulid();
    await seed.db.insert(pendingAgentInputs).values({
      id: inputId,
      taskId: f.s.taskId,
      targetAgentId: f.s.coordinator.id,
      kind: "question_answered",
      refId: f.todo.todoId,
      payload: "Answer",
      dispatchClaimedAt: new Date(),
      deliveryAttemptId: attempt,
      sentSpawnIncarnationId: f.incarnation,
    });
    vi.mocked(sendRuntimeCommand).mockRejectedValue(
      new Error("get_todo must not send runtime commands"),
    );
    const response = await callTool(f.token, "get_todo", { id: f.todo.id });
    expect(response.error).toBeUndefined();
    expect(response.result?.isError, JSON.stringify(response)).not.toBe(true);
    // Read committed state before invoking the local proxy-rendering helper.
    expect(
      await env.readCommitted("SELECT id FROM pending_agent_inputs WHERE id = $1", [inputId]),
    ).toEqual([]);
    expect(
      await env.readCommitted(
        "SELECT agent_id, runtime_id, delivery_attempt_id, spawn_incarnation_id FROM pending_input_cancellations WHERE delivery_attempt_id = $1",
        [attempt],
      ),
    ).toEqual([
      {
        agent_id: f.s.coordinator.id,
        runtime_id: f.runtimeId,
        delivery_attempt_id: attempt,
        spawn_incarnation_id: f.incarnation,
      },
    ]);
    const descriptor = materializationOf(response.result ?? {});
    expect(descriptor.execution).toEqual({
      agentId: f.s.coordinator.id,
      executionGeneration: 7,
      spawnIncarnationId: f.incarnation,
    });
    expect(descriptor.files).toHaveLength(2);
    expect(response.result?.content[0]?.text).toContain("Question ".repeat(80));
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("(c) read_channel holds no transaction across delayed Slack replies", async () => {
    const f = await fixture();
    const integration = await seedSlackIntegration(seed.db, f.s);
    const [channel] = await seed.db
      .insert(taskChannels)
      .values({
        taskId: f.s.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: crypto.randomUUID(),
        coordinates: {
          installationId: integration.integration.id,
          channel: "C_THREAD",
          thread_ts: "1700000000.000100",
        },
        accessRevision: integration.integration.accessRevision,
        bindingRevision: integration.binding.bindingRevision,
      })
      .returning();
    if (!channel) throw new Error("channel fixture missing");
    const fake = createFakeSlackClient({
      replies: {
        "C_THREAD:1700000000.000100": [
          { user: "U1", ts: "1700000000.000100", text: "Thread parent" },
        ],
      },
    });
    const entered = barrier();
    const releaseReplies = barrier();
    const replies = fake.conversationsReplies.bind(fake);
    fake.conversationsReplies = async (args) => {
      assertRuntimeIoOutsideTransaction("Slack replies");
      entered.release();
      await releaseReplies.wait;
      return replies(args);
    };
    setSlackRoutingClientFactory(() => fake);
    vi.mocked(sendRuntimeCommand).mockRejectedValue(
      new Error("read_channel must not send runtime commands"),
    );
    const request = callTool(f.token, "read_channel", { channel: channel.id });
    try {
      await Promise.race([
        entered.wait,
        request.then((result) => {
          throw new Error(`tool returned before Slack replies: ${JSON.stringify(result)}`);
        }),
      ]);
      await assertSessionConnectionFree(actor);
      for (let sample = 0; sample < 3; sample++) {
        await seed.query("SELECT pg_sleep(0.15)");
        expect(
          await env.readCommitted(
            "SELECT pid FROM pg_stat_activity WHERE datname = $1 AND state LIKE 'idle in transaction%'",
            [env.database],
          ),
        ).toEqual([]);
      }
      releaseReplies.release();
      const response = await request;
      expect(response.error).toBeUndefined();
      expect(response.result?.isError, JSON.stringify(response)).not.toBe(true);
      expect(response.result?.content[0]?.text).toContain("Thread parent");
      const transcript = response.result?.content[0]?.text ?? "";
      expect(transcript.split("\n")[0]).toBe(channel.id);
      expect(transcript).toContain("U1\tthird_party:");
      expect(transcript).not.toContain("older messages truncated");
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      releaseReplies.release();
      await request;
      setSlackRoutingClientFactory();
    }
  });

  it("concurrent valid completions commit exactly one nudge at a shared HEAD", async () => {
    const f = await fixture();
    const second = await mcpCreateTodo(seed.db, f.session, { content: "Second completion" });
    const bothProbed = barrier();
    let probes = 0;
    vi.mocked(sendRuntimeCommand).mockImplementation(async (_id, command) => {
      assertRuntimeIoOutsideTransaction(command.type);
      probes += 1;
      if (probes === 2) bothProbed.release();
      await bothProbed.wait;
      return ack(true);
    });
    const complete = (writer: PostgresSession, id: number) => {
      const fence: FencedMutation = (body) =>
        withRuntimeMcpMutationFence(writer.db, f.session, "complete_todo", body);
      return withCommitClaimGate(
        writer.db,
        f.session,
        fence,
        { tool: "complete_todo", commitSha: HEAD },
        (tx, beforeWrite) =>
          mcpCompleteTodo(tx, f.session, { id, commit_sha: HEAD }, { beforeWrite }),
      );
    };
    const results = await Promise.allSettled([
      complete(actor, f.todo.id),
      complete(other, second.id),
    ]);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((result) => result.status === "rejected");
    expect(rejected?.status === "rejected" ? String(rejected.reason) : "").toMatch(
      /uncommitted changes/,
    );
    const [owner] = await seed.db.select().from(agents).where(eq(agents.id, f.session.agentId));
    expect(owner?.commitClaimNudgeSha).toBe(HEAD);
    const completed = await seed.db
      .select()
      .from(todos)
      .where(and(eq(todos.taskId, f.s.taskId), eq(todos.completed, true)));
    expect(completed).toHaveLength(1);
  });
});
