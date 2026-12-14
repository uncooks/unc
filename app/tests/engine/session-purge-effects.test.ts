import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { agents, events, runtimes, taskEffects, taskStates } from "@/server/db/schema";
import { armLifecycleEffects, preallocateEffectIntents } from "@/server/task-state/effects/arm";
import { rearmEffect } from "@/server/task-state/effects/rearm";
import { runEffectSweep } from "@/server/task-state/effects/dispatcher";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import type { SessionAuthority } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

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
  const [intent] = preallocateEffectIntents([
    {
      kind: "task_data_purge",
      target: f.taskId,
      payload: {
        sessionOwners: [
          { agentId: f.coordinator.id, runtimeId: first.runtimeId, repoUrl: null },
          { agentId: f.worker.id, runtimeId: second.runtimeId, repoUrl: "https://github.com/o/r" },
        ],
      },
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
  return { ...database, f, parentId: intent.id, sessions, runParent, children };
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
  it("a vanished agent row leaves the frozen session address valid", async () => {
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
      const result = await runEffectSweep(f.db, {
        lane: "runtime",
        localSessions: f.sessions,
        kinds: ["agent_session_purge"],
        limit: 10,
      });
      expect(result.completed).toBe(2);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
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
        expect(vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[0]).toBe(session.runtimeId);
      }
      expect((await f.children()).map((e) => e.state)).toEqual(["succeeded", "succeeded"]);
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
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(f.pglite);
    }
  });
});
