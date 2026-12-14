import { agents, runtimes, taskEffects, tasks } from "@/server/db/schema";
import { armDreamWakeInTransaction } from "@/server/engine/dream-wake";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { type LocalReadySession } from "@/server/runtime/connection";
import { sessionAuthority, type SessionAuthority } from "@/server/runtime/session-authority";
import { startSchedulerWorker } from "@/server/scheduler/worker";
import { runSocketFreeEffects } from "@/server/task-state/effects/dispatcher";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  dreamAgent,
  reportDreamSpawned,
  restDreamAgents,
  seedIdleDreamTask,
} from "../helpers/idle-dream-wake";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { NOW } from "../helpers/scheduler-foundation";

const localSockets = new Map<string, SessionAuthority>();
vi.mock("@/server/runtime/connection", async (original) => {
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return {
    ...currentRuntimeConnectionMock(
      await original<typeof import("@/server/runtime/connection")>(),
      {
        authorityForRuntime: (id) => localSockets.get(id) ?? null,
        isRuntimeConnected: (id) => localSockets.has(id),
      },
    ),
    localReadySessions: () =>
      [...localSockets.values()].map(({ runtimeId, connectionId, activeConnectionSeq }) => ({
        runtimeId,
        connectionId,
        activeConnectionSeq,
      })),
  };
});
vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  localSockets.clear();
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(acceptRuntimeCommand);
});
afterEach(async () => {
  localSockets.clear();
  vi.useRealTimers();
  await destroyTestDatabase(pglite);
});

async function ownerPoll(session: LocalReadySession, now = NOW) {
  localSockets.clear();
  localSockets.set(
    session.runtimeId,
    sessionAuthority(session.runtimeId, session.connectionId, session.activeConnectionSeq),
  );
  const errors: Error[] = [];
  const messages: string[] = [];
  const worker = startSchedulerWorker(db, {
    now: () => now,
    localSessions: () => [session],
    onError: (error) => {
      errors.push(error);
    },
    deps: {
      log: (message) => {
        messages.push(message);
      },
    },
  });
  try {
    await worker.poll();
  } finally {
    await worker.stop();
  }
  expect(errors).toEqual([]);
  expect(messages.filter((message) => message.includes("failed"))).toEqual([]);
}

describe("stopped dream host admission", () => {
  it.each([false, true])(
    "DB repair admits A while a stopped worker retains B, pinned=%s",
    async (pinned) => {
      const f = await seedIdleDreamTask(db);
      if (!f.worker) throw new Error("missing worker");
      await restDreamAgents(db, [f.worker.id]);
      const { runtimeId: a } = await createTestRuntime(db, {
        accountId: f.accountId,
      });
      const sessionA = { runtimeId: a, connectionId: "dream-owner-A", activeConnectionSeq: 1 };
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: sessionA.connectionId,
          activeConnectionSeq: 1,
          connectionLeaseAt: NOW,
          lastUsageProbeAt: NOW,
          worktreeSweepDueAt: new Date(NOW.getTime() + 3_600_000),
          safetyCheckAt: null,
        })
        .where(eq(runtimes.id, a));
      await db
        .update(runtimes)
        .set({ status: "disconnected", activeConnectionId: null, safetyCheckAt: null })
        .where(eq(runtimes.id, f.runtimeId));
      await db
        .update(tasks)
        .set({ runtimeId: pinned ? a : null })
        .where(eq(tasks.id, f.taskId));
      const witness = new Date();
      await db.update(agents).set({ dreamingQueuedAt: witness }).where(eq(agents.id, f.worker.id));
      expect(await dreamAgent(db, f.worker.id)).toMatchObject({
        runtimeId: f.runtimeId,
        pid: null,
        stopReason: "idle_ttl",
      });
      localSockets.clear();
      const repairId = await armDreamWakeInTransaction(db, f.taskId, {
        agentId: f.worker.id,
        executionGeneration: 0,
        mode: "worker_shutdown",
        witness: witness.toISOString(),
      });
      const outcome = await runSocketFreeEffects(db, {
        effectIds: [repairId],
        localSessions: [],
        now: NOW,
      });
      const [repair] = await db.select().from(taskEffects).where(eq(taskEffects.id, repairId));
      expect(outcome).toMatchObject({ claimed: 1, failed: 1 });
      expect(repair?.lastError).toBe("waiting for resumed Idle");
      const child = (
        await db.select().from(taskEffects).where(eq(taskEffects.effectKind, "runtime_wake"))
      )[0];
      expect(child).toMatchObject({
        runtimeId: a,
        state: "pending",
        attempts: 0,
        leaseToken: null,
        agentId: String(f.worker.id),
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
      await ownerPoll(sessionA);
      expect(
        vi
          .mocked(sendRuntimeCommand)
          .mock.calls.filter(([, command]) => command.type === "SpawnAgent"),
      ).toHaveLength(1);
      expect(vi.mocked(sendRuntimeCommand).mock.calls.every(([runtimeId]) => runtimeId === a)).toBe(
        true,
      );
      await reportDreamSpawned(db, f.worker.id);
      expect(
        (
          await db
            .select()
            .from(taskEffects)
            .where(eq(taskEffects.id, child?.id ?? "missing"))
        )[0]?.state,
      ).toBe("succeeded");
    },
  );
});
