import { agents, schedulerWakeups, tasks } from "@/server/db/schema";
import { requestTaskDispatch } from "@/server/engine/scheduler-dispatch";
import { requestDispatch } from "@/server/scheduler/wakeups";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { runGuardedTerminalCommand } from "@/server/task-state/terminal-writers";
import { eq } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

async function fixture(db: TestDb) {
  const s = await scaffoldTask(db, { taskStatus: "created", withWorker: false });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: s.accountId,
    availableAdapters: [{ id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] }],
  });
  await db.transaction((tx) => requestDispatch(tx, runtimeId));
  return { ...s, runtimeId };
}

async function wakeups(db: TestDb) {
  return db.select().from(schedulerWakeups).orderBy(schedulerWakeups.runtimeId);
}

describe("scheduler producer transactions", () => {
  it("terminal transitions wake task pin and process hosts in their owner transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await fixture(db);
      const host = await createTestRuntime(db, { accountId: s.accountId });
      await db
        .update(agents)
        .set({ runtimeId: host.runtimeId })
        .where(eq(agents.id, s.coordinator.id));
      await db.update(tasks).set({ runtimeId: host.runtimeId }).where(eq(tasks.id, s.taskId));
      const before = await wakeups(db);
      const input = {
        taskId: s.taskId,
        commandId: "producer-terminal",
        ingress: "browser" as const,
        actionOwner: { ownerKind: "task" as const, ownerId: null },
        proposal: {
          type: "close" as const,
          fromPhase: "setup" as const,
          closure: { outcome: "abandoned" as const, cause: "user" as const },
        },
      };
      const transaction = db.transaction.bind(db);
      const trap = vi.spyOn(db, "transaction").mockImplementation((run, config) =>
        transaction(async (tx) => {
          await run(tx);
          throw new Error("producer rollback");
        }, config),
      );
      try {
        await expect(runGuardedTerminalCommand(db, input)).rejects.toThrow("producer rollback");
      } finally {
        trap.mockRestore();
      }
      expect(await wakeups(db)).toEqual(before);
      await runGuardedTerminalCommand(db, input);
      const committed = await wakeups(db);
      expect(committed.find((row) => row.runtimeId === s.runtimeId)).toEqual(
        before.find((row) => row.runtimeId === s.runtimeId),
      );
      expect(committed.find((row) => row.runtimeId === host.runtimeId)?.seq).toBeGreaterThan(0);
      await db.transaction((tx) => requestTaskDispatch(tx, s.taskId));
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("dormancy park commits its wakeup and rolls it back with the episode", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await fixture(db);
      await installLegacyTaskStatusPreset(db, s.taskId, "running");
      const now = new Date();
      const anchor = new Date(now.getTime() - 60_000);
      await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, s.taskId));
      await db
        .update(agents)
        .set({ runtimeId: s.runtimeId, state: "unknown", pid: null })
        .where(eq(agents.id, s.coordinator.id));
      const owners = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      const before = await wakeups(db);
      const transaction = db.transaction.bind(db);
      const rollback = vi.spyOn(db, "transaction").mockImplementation((run, config) =>
        transaction(async (tx) => {
          await run(tx);
          expect(await tx.select().from(schedulerWakeups)).toEqual(before);
          throw new Error("producer rollback");
        }, config),
      );
      try {
        await expect(
          applyDormancyPark(db, { taskId: s.taskId, now, anchor, agents: owners }),
        ).rejects.toThrow("producer rollback");
      } finally {
        rollback.mockRestore();
      }
      expect(await wakeups(db)).toEqual(before);
      expect(
        await applyDormancyPark(db, { taskId: s.taskId, now, anchor, agents: owners }),
      ).toMatchObject({ parked: true });
      expect((await wakeups(db)).find((row) => row.runtimeId === s.runtimeId)?.seq).toBe(
        (before.find((row) => row.runtimeId === s.runtimeId)?.seq ?? 0) + 2,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
