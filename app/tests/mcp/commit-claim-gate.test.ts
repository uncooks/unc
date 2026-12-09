/* eslint-disable @typescript-eslint/no-restricted-types -- mutation fences pass transaction handles through the AppDb callback contract. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { agents, events, todos } from "@/server/db/schema";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { mcpCompleteTodo, mcpCreateTodo } from "@/server/engine/todos";
import { withCommitClaimGate } from "@/server/mcp/commit-claim-gate";
import { withRuntimeMcpMutationFence, type FencedMutation } from "@/server/mcp/mutation-authority";
import { CommandAckRejectedError, sendRuntimeCommand } from "@/server/runtime/commands";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";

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
let database: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  database = await createTestDatabase();
  vi.mocked(sendRuntimeCommand)
    .mockReset()
    .mockImplementation(() => {
      assertRuntimeIoOutsideTransaction("WorktreeStatus");
      return Promise.resolve({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        accepted: true,
        result: {
          gitBacked: true,
          head: HEAD,
          dirty: true,
          changedCount: 1,
          changedPaths: ["app/test.ts"],
        },
      });
    });
});
afterEach(async () => {
  await destroyTestDatabase(database.pglite);
});

async function fixture() {
  const { db } = database;
  const { runtimeId } = await createTestRuntime(db, {
    accountId: "claim-account",
  });
  const s = await scaffoldTask(db, {
    withWorker: true,
    withRuntime: { coordinatorRuntimeId: runtimeId, workerRuntimeId: runtimeId },
    coordinatorState: "working",
  });
  const incarnation = crypto.randomUUID();
  await db
    .update(agents)
    .set({ executionGeneration: 7, turnIncarnationId: incarnation })
    .where(eq(agents.id, s.coordinator.id));
  const session = buildMcpSession(s, "coordinator", { runtimeId, executionGeneration: 7 });
  const todo = await mcpCreateTodo(db, session, { content: "Commit gate test" });
  const fence: FencedMutation = (body) =>
    withRuntimeMcpMutationFence(db, session, "complete_todo", body);
  const complete = (id = todo.id, commitSha: string | undefined = HEAD) =>
    withCommitClaimGate(
      db,
      session,
      fence,
      { tool: "complete_todo", commitSha },
      (tx, beforeWrite) =>
        mcpCompleteTodo(tx, session, { id, commit_sha: commitSha }, { beforeWrite }),
    );
  const owner = async () =>
    (await db.select().from(agents).where(eq(agents.id, session.agentId)))[0];
  const storedTodo = async () =>
    (await db.select().from(todos).where(eq(todos.id, todo.todoId)))[0];
  return { db, s, session, todo, fence, complete, owner, storedTodo, runtimeId, incarnation };
}

describe("commit-claim gate", () => {
  it("commits the first nudge while leaving completion untouched, then permits the same claim", async () => {
    const f = await fixture();
    await expect(f.complete()).rejects.toThrow(/uncommitted changes/);
    expect((await f.owner())?.commitClaimNudgeSha).toBe(HEAD);
    expect((await f.storedTodo())?.completed).toBe(false);
    await expect(f.complete()).resolves.toEqual({ ok: true });
    expect((await f.storedTodo())?.completed).toBe(true);
  });

  it.each(["missing", "assignment", "completed", "other worker"] as const)(
    "does not spend a marker on an invalid %s todo",
    async (invalid) => {
      const f = await fixture();
      let id = f.todo.id;
      if (invalid === "missing") id = 999;
      if (invalid === "assignment")
        await f.db.update(todos).set({ kind: "assignment" }).where(eq(todos.id, f.todo.todoId));
      if (invalid === "completed")
        await f.db.update(todos).set({ completed: true }).where(eq(todos.id, f.todo.todoId));
      // Worker authority, unlike the coordinator, cannot complete another agent's todo.
      const session =
        invalid === "other worker"
          ? buildMcpSession(f.s, "worker", { runtimeId: f.runtimeId })
          : f.session;
      const fence: FencedMutation = (body) =>
        withRuntimeMcpMutationFence(f.db, session, "complete_todo", body);
      await expect(
        withCommitClaimGate(
          f.db,
          session,
          fence,
          { tool: "complete_todo", commitSha: HEAD },
          (tx, beforeWrite) => mcpCompleteTodo(tx, session, { id }, { beforeWrite }),
        ),
      ).rejects.toThrow(/not found|assignment|already completed|another agent/);
      const [worker] = await f.db.select().from(agents).where(eq(agents.id, session.agentId));
      expect(worker?.commitClaimNudgeSha).toBeNull();
    },
  );

  it("probes before opening the fence with the captured exact identity", async () => {
    const f = await fixture();
    let entered = false;
    vi.mocked(sendRuntimeCommand).mockImplementationOnce((...args) => {
      expect(entered).toBe(false);
      assertRuntimeIoOutsideTransaction(args[1].type);
      expect(args[0]).toBe(f.runtimeId);
      expect(args[1]).toEqual({
        type: "WorktreeStatus",
        agentId: String(f.session.agentId),
        expectedExecutionGeneration: 7,
        expectedSpawnIncarnationId: f.incarnation,
      });
      return Promise.resolve({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
        accepted: true,
        result: { gitBacked: true, head: HEAD, dirty: false },
      });
    });
    const fence: FencedMutation = (body) => {
      entered = true;
      return f.fence(body);
    };
    await withCommitClaimGate(
      f.db,
      f.session,
      fence,
      { tool: "complete_todo", commitSha: HEAD },
      (tx, beforeWrite) => mcpCompleteTodo(tx, f.session, { id: f.todo.id }, { beforeWrite }),
    );
    expect(entered).toBe(true);
    expect(sendRuntimeCommand).toHaveBeenCalledOnce();
  });

  it.each([
    "runtimeId",
    "executionGeneration",
    "turnIncarnationId",
    "worktreePath",
    "executionRepo",
  ] as const)("refuses a %s owner change between probe and fence", async (field) => {
    const f = await fixture();
    const fence: FencedMutation = async (body) => {
      {
        const changes =
          field === "runtimeId"
            ? { runtimeId: null }
            : field === "executionGeneration"
              ? { executionGeneration: 8 }
              : field === "turnIncarnationId"
                ? { turnIncarnationId: crypto.randomUUID() }
                : field === "worktreePath"
                  ? { worktreePath: "/changed" }
                  : {
                      executionRepo: {
                        kind: "scratch" as const,
                        projectId: f.s.projectId,
                        readOnly: true,
                      },
                    };
        await f.db.update(agents).set(changes).where(eq(agents.id, f.session.agentId));
      }
      // Keep this fence DB-only to exercise the captured-owner check itself.
      return f.db.transaction((tx) => body(tx as unknown as AppDb));
    };
    await expect(
      withCommitClaimGate(
        f.db,
        f.session,
        fence,
        { tool: "complete_todo", commitSha: HEAD },
        (tx, beforeWrite) => mcpCompleteTodo(tx, f.session, { id: f.todo.id }, { beforeWrite }),
      ),
    ).rejects.toThrow(
      field === "runtimeId"
        ? "runtime changed"
        : field === "executionGeneration"
          ? "generation changed"
          : field === "turnIncarnationId"
            ? "incarnation changed"
            : field === "worktreePath"
              ? "worktree assignment changed"
              : "execution repository assignment changed",
    );
    expect((await f.storedTodo())?.completed).toBe(false);
    expect((await f.owner())?.commitClaimNudgeSha ?? null).toBeNull();
  });

  it("records only rejected git probes and dedupes by the live incarnation", async () => {
    const f = await fixture();
    const notices = () =>
      f.db.select().from(events).where(eq(events.eventType, "SystemExternalFailed"));
    const invoke = async () =>
      withCommitClaimGate(
        f.db,
        f.session,
        f.fence,
        { tool: "complete_todo", commitSha: HEAD },
        async (_tx, beforeWrite) => beforeWrite(),
      );
    const reject = new CommandAckRejectedError(
      "probe",
      "private git detail",
      undefined,
      "worktree_git_failed",
    );
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
      new CommandAckRejectedError("probe", "unknown agent"),
    );
    await invoke();
    expect(await notices()).toEqual([]);
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(reject).mockRejectedValueOnce(reject);
    await invoke();
    await invoke();
    expect(await notices()).toMatchObject([
      {
        agentId: f.session.agentId,
        taskId: f.session.taskId,
        dedupeKey: `worktree-status-failed:${f.session.agentId}:7:${f.incarnation}`,
        payload: { type: "SystemExternalFailed", operation: "git_status" },
      },
    ]);
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async () => {
      await f.db
        .update(agents)
        .set({ turnIncarnationId: crypto.randomUUID() })
        .where(eq(agents.id, f.session.agentId));
      throw reject;
    });
    await expect(invoke()).rejects.toThrow(/incarnation changed/);
    expect(await notices()).toHaveLength(1);
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(reject);
    await invoke();
    expect(await notices()).toHaveLength(2);
  });

  it("skips the probe for a claim without a SHA", async () => {
    const f = await fixture();
    await withCommitClaimGate(
      f.db,
      f.session,
      f.fence,
      { tool: "complete_todo" },
      (tx, beforeWrite) => mcpCompleteTodo(tx, f.session, { id: f.todo.id }, { beforeWrite }),
    );
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect((await f.owner())?.commitClaimNudgeSha).toBeNull();
  });
});
