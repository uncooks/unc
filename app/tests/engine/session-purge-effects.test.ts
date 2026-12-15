import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agents, events, runtimes, taskEffects, taskStates } from "@/server/db/schema";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { authorityForRuntime, isRuntimeConnected } from "@/server/runtime/connection";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { FIXTURE_GIT_ROUTE } from "../helpers/verified-git-execution";

// Avoid loading the connection's lifecycle graph before its mock is installed.
vi.mock("@/server/runtime/connection", () => ({
  authorityForRuntime: vi.fn((runtimeId: string): SessionAuthority => ({
    runtimeId,
    connectionId: `test:${runtimeId}`,
    activeConnectionSeq: 1,
    assertHeld: () => Promise.resolve(),
    runFenced: (db, mutate) => db.transaction(mutate),
  })),
  isRuntimeConnected: vi.fn(() => true),
  localReadySessions: vi.fn(() => []),
}));
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});

async function fixture() {
  const database = await createTestDatabase();
  const { db } = database;
  const f = await scaffoldTask(db, { withWorker: true, taskStatus: "completed" });
  const first = await createTestRuntime(db, { accountId: f.accountId });
  const second = await createTestRuntime(db, { accountId: f.accountId });
  const sessions = [first, second].map(({ runtimeId }) => ({
    runtimeId,
    connectionId: `test:${runtimeId}`,
    activeConnectionSeq: 1,
  }));
  for (const session of sessions)
    await db
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: session.connectionId,
        activeConnectionSeq: 1,
        connectionLeaseAt: new Date(),
      })
      .where(eq(runtimes.id, session.runtimeId));
  const [closure] = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, f.taskId), eq(events.eventType, "TaskCompleted")))
    .limit(1);
  if (!closure || !f.worker) throw new Error("missing closure fixture");
  const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.taskId));
  if (!state) throw new Error("missing state");
  const sessionOwners = [
    {
      agentId: f.coordinator.id,
      runtimeId: first.runtimeId,
      executionGeneration: 3,
      spawnIncarnationId: crypto.randomUUID(),
      repoUrl: null,
    },
    {
      agentId: f.worker.id,
      runtimeId: second.runtimeId,
      executionGeneration: 5,
      spawnIncarnationId: crypto.randomUUID(),
      worktreePath: `/worktrees/verified/${f.worker.id}`,
      ...FIXTURE_GIT_ROUTE,
    },
  ];
  const expectedCommands = new Map(
    sessionOwners.map((owner) => [
      owner.runtimeId,
      {
        type: "PurgeAgentSession",
        taskId: f.taskId,
        agentId: String(owner.agentId),
        expectedExecutionGeneration: owner.executionGeneration,
        expectedSpawnIncarnationId: owner.spawnIncarnationId,
        ...(owner.repoUrl === null
          ? {}
          : {
              repoUrl: owner.repoUrl,
              worktreePath: owner.worktreePath,
              verifiedOwner: owner.verifiedOwner,
            }),
      },
    ]),
  );
  const [intent] = preallocateEffectIntents([
    {
      kind: "task_data_purge",
      target: f.taskId,
      payload: { sessionOwners },
    },
  ]);
  if (!intent) throw new Error("missing intent");
  await db.transaction((tx) =>
    armLifecycleEffects(
      tx,
      { taskId: f.taskId, lifecycleEventId: closure.id, originCycle: state.cycle },
      [intent],
    ),
  );
  const runParent = () => runEffectSweep(db, { lane: "db", effectIds: [intent.id], limit: 1 });
  const children = () =>
    db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, f.taskId), eq(taskEffects.effectKind, "agent_session_purge")),
      );
  return { ...database, f, parentId: intent.id, sessions, runParent, children, expectedCommands };
}

describe("runtime-routed session purge children", () => {
  it("a parent retry adopts the same children", async () => {
    const f = await fixture();
    try {
      expect((await f.runParent()).completed).toBe(1);
      const first = await f.children();
      expect(first).toHaveLength(2);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await rearmEffect(f.db, f.parentId, { reset: true });
      expect((await f.runParent()).completed).toBe(1);
      expect((await f.children()).map((e) => e.id).sort()).toEqual(first.map((e) => e.id).sort());
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("a reopen before dispatch kills the child", async () => {
    const f = await fixture();
    try {
      await f.runParent();
      await f.db.update(taskStates).set({ cycle: 2 }).where(eq(taskStates.taskId, f.f.taskId));
      await runEffectSweep(f.db, {
        lane: "runtime",
        localSessions: f.sessions,
        kinds: ["agent_session_purge"],
        limit: 10,
      });
      expect((await f.children()).map((e) => e.state)).toEqual(["dead", "dead"]);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("replays the exact frozen session address after the agent row vanishes", async () => {
    const f = await fixture();
    try {
      await f.runParent();
      await f.db
        .update(agents)
        .set({ lastLifecycleEventId: null })
        .where(eq(agents.taskId, f.f.taskId));
      await f.db
        .delete(events)
        .where(and(eq(events.taskId, f.f.taskId), eq(events.lifecycleSubjectKind, "agent")));
      await f.db.delete(agents).where(eq(agents.taskId, f.f.taskId));
      const send = vi.mocked(sendRuntimeCommand);
      send.mockImplementationOnce(async (...args) => {
        await acceptRuntimeCommand(...args);
        throw new Error("Session purge receipt unavailable");
      });
      const sweep = () =>
        runEffectSweep(f.db, {
          lane: "runtime",
          localSessions: f.sessions,
          kinds: ["agent_session_purge"],
          limit: 10,
        });
      expect((await sweep()).completed).toBe(1);
      expect(send).toHaveBeenCalledTimes(2);
      for (const [runtimeId, command] of send.mock.calls)
        expect(command).toEqual(f.expectedCommands.get(runtimeId));
      const firstCall = send.mock.calls[0];
      const retry = (await f.children()).find((child) => child.target === firstCall?.[0]);
      if (!retry || !firstCall) throw new Error("Missing session purge retry");
      expect(retry.state).toBe("pending");
      await rearmEffect(f.db, retry.id, { clearRetryGate: true });
      expect((await sweep()).completed).toBe(1);
      expect(send).toHaveBeenCalledTimes(3);
      const replay = send.mock.calls[2];
      expect([replay?.[0], replay?.[1], replay?.[4]]).toEqual([
        firstCall[0],
        firstCall[1],
        firstCall[4],
      ]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("each runtime completes only its own child", async () => {
    const f = await fixture();
    try {
      await f.runParent();
      for (const session of f.sessions) {
        const result = await runEffectSweep(f.db, {
          lane: "runtime",
          runtimeId: session.runtimeId,
          localSessions: [session],
          kinds: ["agent_session_purge"],
          limit: 10,
        });
        expect(result.completed).toBe(1);
        const [runtimeId, command] = vi.mocked(sendRuntimeCommand).mock.calls.at(-1) ?? [];
        expect(runtimeId).toBe(session.runtimeId);
        expect(command).toEqual(f.expectedCommands.get(session.runtimeId));
      }
      expect((await f.children()).map((e) => e.state)).toEqual(["succeeded", "succeeded"]);
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("keeps an existing runtime pending if it disconnects before dispatch", async () => {
    const f = await fixture();
    try {
      await f.runParent();
      const session = f.sessions[0];
      if (!session) throw new Error("Missing session fixture");
      vi.mocked(isRuntimeConnected).mockReturnValueOnce(false);
      const result = await runEffectSweep(f.db, {
        lane: "runtime",
        runtimeId: session.runtimeId,
        localSessions: [session],
        kinds: ["agent_session_purge"],
        limit: 1,
      });
      expect(result.claimed).toBe(1);
      expect(result.completed).toBe(0);
      expect((await f.children()).find((e) => e.target === session.runtimeId)).toMatchObject({
        state: "pending",
        lastError: "Owning runtime unavailable for session purge",
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
  it("a deleted runtime settles in the DB lane with source_runtime_deleted", async () => {
    const f = await fixture();
    try {
      await f.runParent();
      const runtimeId = f.sessions[0]?.runtimeId ?? "";
      await f.db.delete(runtimes).where(eq(runtimes.id, runtimeId));
      const result = await runEffectSweep(f.db, {
        lane: "db",
        kinds: ["agent_session_purge"],
        limit: 10,
      });
      expect(result.failed).toBe(1);
      expect((await f.children()).find((e) => e.target === runtimeId)).toMatchObject({
        state: "dead",
        lastError: "source_runtime_deleted",
      });
      expect(authorityForRuntime).not.toHaveBeenCalled();
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});
