import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn, acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { seedRuntimeAuthorityGates } from "../helpers/runtime-fixtures";
/**
 * Input a fenced MCP tool queues for a live agent reaches the runtime only
 * after the fence commits.
 *
 * `finish_assignment`, `resolve_blocker` and `answer_question` queue a row for
 * the agent on the other end and then make it drainable. Under the fence their
 * handle is the open transaction, so sending there would put input on the wire
 * that a later rollback removes. The fence collects the target and drains it on
 * the root handle after commit.
 */
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import { setTestDb, type AppDb } from "@/server/db/client";
import { agents, appRelations, runtimes, tasks } from "@/server/db/schema";
import { mcpAskAgent, mcpAssign, mcpRaiseBlocker } from "@/server/engine/todo-create";
import { mcpAnswerQuestion, mcpFinishAssignment, mcpResolveBlocker } from "@/server/engine/todos";
import {
  withRuntimeMcpMutationFence,
  type RuntimeBackedMcpMutationTool,
} from "@/server/mcp/mutation-authority";
import type { ResolvedMcpSession } from "@/server/mcp/session";
import { getMcpJwtSecret, signMcpJwt } from "@/server/mcp/auth";
import { handleMcpRequest } from "@/server/mcp/handler";
import { formatTaskSessionClaimForTest } from "../helpers/session-claims";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { resetUiHubForTests } from "@/server/ui/hub";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { countCommitted } from "../helpers/postgres-task-state";

const CONNECTION_ID = "post-commit-delivery-connection";

/** Each runtime command with the actor's query log length when it was sent. */
const sent = vi.hoisted(() => ({
  log: [] as string[],
  commands: [] as { type: string; agentId: string | number | null; logIndex: number }[],
}));

vi.mock("@/server/runtime/connection", { spy: true });

vi.mock("@/server/runtime/commands", { spy: true });

interface Fixture {
  s: ScaffoldResult;
  workerId: number;
  coordinator: ResolvedMcpSession;
  worker: ResolvedMcpSession;
}

beforeEach(() => {
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  vi.mocked(connection.runtimeHasCapability).mockReturnValue(true);
  vi.mocked(connection.authorityForRuntime).mockImplementation((runtimeId) =>
    sessionAuthority(runtimeId, CONNECTION_ID, 1),
  );
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(async (...args) => {
    const command = args[1];
    sent.commands.push({
      type: command.type,
      agentId: "agentId" in command ? command.agentId : null,
      logIndex: sent.log.length,
    });
    return acceptRuntimeCommand(...args);
  });
});

describePostgres("MCP mutation fence delivers queued input after commit", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let actor: PostgresSession;
  let taskNumber = 950;

  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "mcp-fence-post-commit-delivery",
      schema: { kind: "app" },
    });
    seed = await env.session("post-commit delivery seeder");
    actor = await env.session("fenced mcp actor", {
      onQuery: (query) => {
        sent.log.push(query);
      },
    });
  }, 180_000);

  afterAll(async () => {
    resetUiHubForTests();
    await env.destroy();
  });

  beforeEach(() => {
    resetUiHubForTests();
  });

  /** A running task whose idle coordinator and worker are live on one runtime. */
  async function fixture(): Promise<Fixture> {
    taskNumber += 1;
    const s = await scaffoldTask(seed.db, {
      withWorker: true,
      workerState: "idle",
      coordinatorState: "idle",
      taskNumber,
      taskSlug: `post-commit-delivery-${String(taskNumber)}`,
    });
    if (!s.worker) throw new Error("scaffold worker missing");
    const runtimeId = `post-commit-delivery-${ulid().toLowerCase()}`;
    await seed.db.insert(runtimes).values({
      id: runtimeId,
      accountId: s.accountId,
      name: runtimeId,
      apiKeyHash: "0".repeat(64),
      status: "connected",
      activeConnectionId: CONNECTION_ID,
      activeConnectionSeq: 1,
      availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "opus" }] }],
    });
    await seedRuntimeAuthorityGates(seed.db);
    await seed.db.update(tasks).set({ runtimeId }).where(eq(tasks.id, s.taskId));
    for (const [agentId, pid] of [
      [s.coordinator.id, 5101],
      [s.worker.id, 5102],
    ] as const) {
      await seed.db
        .update(agents)
        .set({
          runtimeId,
          pid,
          sessionId: crypto.randomUUID(),
          sessionProvisional: false,
          turnIncarnationId: crypto.randomUUID(),
          turnEpoch: 0,
        })
        .where(eq(agents.id, agentId));
    }
    return {
      s,
      workerId: s.worker.id,
      coordinator: buildMcpSession(s, "coordinator", { runtimeId, requirePlanApproval: false }),
      worker: buildMcpSession(s, "worker", { runtimeId }),
    };
  }

  /** Run one fenced tool body and report its sends relative to the commit. */
  async function fenced(
    session: ResolvedMcpSession,
    tool: RuntimeBackedMcpMutationTool,
    body: (tx: AppDb) => Promise<{ ok: true }>,
  ): Promise<{ beforeCommit: string[]; afterCommit: string[] }> {
    sent.log.length = 0;
    sent.commands.length = 0;
    await withRuntimeMcpMutationFence(actor.db, session, tool, async (tx) => {
      await body(tx);
    });
    const commitIndex = sent.log.indexOf("commit");
    expect(commitIndex).toBeGreaterThan(sent.log.indexOf("begin"));
    const sends = sent.commands.filter((command) => command.type === "SendInput");
    return {
      beforeCommit: sends.filter((c) => c.logIndex <= commitIndex).map((c) => String(c.agentId)),
      afterCommit: sends.filter((c) => c.logIndex > commitIndex).map((c) => String(c.agentId)),
    };
  }

  it("finish_assignment, resolve_blocker and answer_question send only after the fence commits", async () => {
    const f = await fixture();
    const coordinatorId = String(f.s.coordinator.id);
    const workerId = String(f.workerId);
    const assignment = await mcpAssign(seed.db, f.coordinator, {
      agent_id: f.worker.agentWire,
      content: "post-commit assignment",
    });
    const blocker = await mcpRaiseBlocker(seed.db, f.worker, { content: "post-commit blocker" });
    const question = await mcpAskAgent(seed.db, f.worker, {
      agent_id: f.coordinator.agentWire,
      content: "post-commit question?",
    });

    const finished = await fenced(f.worker, "finish_assignment", (tx) =>
      mcpFinishAssignment(tx, f.worker, { id: assignment.id, outcome: "done" }),
    );
    expect(finished).toEqual({ beforeCommit: [], afterCommit: [coordinatorId] });

    const resolved = await fenced(f.coordinator, "resolve_blocker", (tx) =>
      mcpResolveBlocker(tx, f.coordinator, { id: blocker.id, resolution: "unblocked" }),
    );
    expect(resolved).toEqual({ beforeCommit: [], afterCommit: [workerId] });

    const answered = await fenced(f.coordinator, "answer_question", (tx) =>
      mcpAnswerQuestion(tx, f.coordinator, { id: question.id, answer: "yes" }),
    );
    expect(answered).toEqual({ beforeCommit: [], afterCommit: [workerId] });
  });

  it("commits two concurrent tagged assignments with distinct RPC ids for the same worker", async () => {
    const { s, workerId, worker } = await fixture();
    const token = await signMcpJwt(
      {
        sub: s.coordinator.wireName,
        task: formatTaskSessionClaimForTest(s.taskNumber),
        projectId: s.projectId,
        role: "coordinator",
        executionGeneration: 0,
      },
      getMcpJwtSecret(),
    );
    const call = async (content: string) => {
      const response = await handleMcpRequest(
        new Request("http://localhost/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            Authorization: `Bearer ${token}`,
            "mcp-protocol-version": "2024-11-05",
            "x-unc-client": "workers",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: crypto.randomUUID(),
            method: "tools/call",
            params: { name: "assign", arguments: { agent_id: worker.agentWire, content } },
          }),
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json()) as {
        result?: { isError?: boolean; content: { type: string; text: string }[] };
      };
    };
    setTestDb(drizzle({ client: env.pool(4), relations: appRelations }));
    try {
      const bodies = ["Investigate first", "Investigate second"];
      const replies = await Promise.all(bodies.map(call));
      for (const reply of replies) {
        expect(reply.result?.isError, JSON.stringify(reply)).not.toBe(true);
        expect(reply.result?.content[0]?.text).toMatch(/^#[1-9]\d*(?:\tqueued)?$/);
      }
      expect(new Set(replies.map((reply) => reply.result?.content[0]?.text)).size).toBe(2);
      expect(
        await env.readCommitted(
          "SELECT content, target_agent_id, kind FROM todos WHERE task_id = $1 ORDER BY content",
          [s.taskId],
        ),
      ).toEqual(
        bodies.map((content) => ({ content, target_agent_id: workerId, kind: "assignment" })),
      );
    } finally {
      setTestDb(null);
    }
  });

  it("sends nothing when the fenced body throws after queueing", async () => {
    const f = await fixture();
    const blocker = await mcpRaiseBlocker(seed.db, f.worker, { content: "rolled back blocker" });
    sent.log.length = 0;
    sent.commands.length = 0;
    await expect(
      withRuntimeMcpMutationFence(actor.db, f.coordinator, "resolve_blocker", async (tx) => {
        await mcpResolveBlocker(tx, f.coordinator, { id: blocker.id, resolution: "never" });
        throw new Error("body failed after queueing");
      }),
    ).rejects.toThrow("body failed after queueing");
    expect(sent.commands).toEqual([]);
    expect(
      await countCommitted(env, "pending_agent_inputs", "target_agent_id = $1", [f.workerId]),
    ).toBe(0);
  });
});
