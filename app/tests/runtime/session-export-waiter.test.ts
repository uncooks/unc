import { createDevServerWaiter } from "@/server/runtime/dev-server-waiter";
import { pollRuntimeCompletion } from "@/server/runtime/completion-hints";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createSessionExportWaiter,
  SESSION_EXPORT_TIMEOUT_MS,
} from "@/server/runtime/session-export-waiter";
import {
  createForkContextWaiter,
  completeForkContext,
  rejectForkContextsForRuntime,
  waitForForkContext,
} from "@/server/runtime/fork-context-waiter";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { agents, forkSpawnAttempts } from "@/server/db/schema";
import { eq } from "drizzle-orm";
afterEach(() => vi.useRealTimers());
describe("session export completion hints", () => {
  const meta = {
    exportId: "export",
    projectId: "project",
    accountId: "account",
    requestedBy: "user",
    taskId: "task",
    agentId: 7,
    filename: "export.zip",
    createdAt: 0,
  };
  it("keeps replica registries separate", async () => {
    const a = createSessionExportWaiter(),
      b = createSessionExportWaiter();
    const completion = a.register(meta);
    b.resolve(meta.exportId);
    expect(a.count()).toBe(1);
    a.resolve(meta.exportId);
    await completion;
    expect(a.count()).toBe(0);
  });
  it("rejects on failure and removes its timer", async () => {
    const a = createSessionExportWaiter();
    const completion = a.register(meta);
    const rejected = expect(completion).rejects.toThrow("failed");
    a.reject(meta.exportId, "failed");
    await rejected;
    expect(a.count()).toBe(0);
  });
  it("times out without authorizing or recording completed exports", async () => {
    vi.useFakeTimers();
    const a = createSessionExportWaiter();
    const completion = a.register(meta);
    const rejected = expect(completion).rejects.toThrow("timed out");
    await vi.advanceTimersByTimeAsync(SESSION_EXPORT_TIMEOUT_MS);
    await rejected;
    a.resolve(meta.exportId);
    expect(a.count()).toBe(0);
  });
});
describe("durable fork capture", () => {
  it.each(["success", "failure", "disconnect"] as const)(
    "observes remote %s after an empty lookup without a local hint",
    async (outcome) => {
      const { db, pglite } = await createTestDatabase();
      const a = createForkContextWaiter(),
        b = createForkContextWaiter();
      try {
        const task = await scaffoldTask(db, { taskNumber: 995, withWorker: false });
        const runtime = await createTestRuntime(db, {
          accountId: task.accountId,
        });
        const owner = {
          attemptId: crypto.randomUUID(),
          taskId: task.taskId,
          agentId: task.coordinator.id,
          runtimeId: runtime.runtimeId,
          generation: 0,
          incarnation: crypto.randomUUID(),
        };
        await db
          .update(agents)
          .set({ runtimeId: owner.runtimeId, turnIncarnationId: owner.incarnation })
          .where(eq(agents.id, owner.agentId));
        await db.insert(forkSpawnAttempts).values({
          ...owner,
          rootAttemptId: owner.attemptId,
          repoExpiries: [],
          sourceSessionId: "source",
          sourceAgentId: owner.agentId,
          runtimeCommandId: crypto.randomUUID(),
          state: "dispatching",
        });
        const hint = a.register(owner.attemptId, 5_000);
        const pending = Promise.withResolvers<undefined>();
        const result = waitForForkContext(db, owner, hint.settled, Date.now() + 5_000, () => {
          pending.resolve(undefined);
        }).then(
          () => "captured",
          (error: Error) => error.message,
        );
        await pending.promise;
        await completeForkContext(db, "wrong-runtime", {
          attemptId: owner.attemptId,
          agentId: owner.agentId,
        });
        await completeForkContext(db, owner.runtimeId, {
          attemptId: "wrong-attempt",
          agentId: owner.agentId,
        });
        expect((await db.select().from(forkSpawnAttempts))[0]?.state).toBe("dispatching");
        if (outcome === "disconnect") await rejectForkContextsForRuntime(db, owner.runtimeId);
        else
          await completeForkContext(db, owner.runtimeId, {
            attemptId: owner.attemptId,
            agentId: owner.agentId,
            ...(outcome === "failure" ? { error: "capture failed on B" } : {}),
          });
        b.wake(owner.attemptId);
        expect(a.count()).toBe(1);
        expect(await result).toBe(
          outcome === "success"
            ? "captured"
            : outcome === "failure"
              ? "capture failed on B"
              : "runtime disconnected during fork context capture",
        );
        // The durable result remains readable after the original dispatch budget.
        if (outcome === "success")
          await expect(
            waitForForkContext(db, owner, hint.settled, Date.now() - 1),
          ).resolves.toBeUndefined();
        await expect(
          waitForForkContext(db, { ...owner, generation: 1 }, hint.settled, Date.now() - 1),
        ).rejects.toThrow("timed out");
        hint.release();
        expect(a.count()).toBe(0);
      } finally {
        a.clear();
        b.clear();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("rejects stale execution outcomes and retains superseded completion", async () => {
    const { db, pglite } = await createTestDatabase();
    const hints = createForkContextWaiter();
    try {
      const task = await scaffoldTask(db, { taskNumber: 996, withWorker: false });
      const runtime = await createTestRuntime(db, {
        accountId: task.accountId,
      });
      const owner = {
        attemptId: crypto.randomUUID(),
        taskId: task.taskId,
        agentId: task.coordinator.id,
        runtimeId: runtime.runtimeId,
        generation: 0,
        incarnation: crypto.randomUUID(),
      };
      await db
        .update(agents)
        .set({
          runtimeId: owner.runtimeId,
          executionGeneration: 1,
          turnIncarnationId: crypto.randomUUID(),
        })
        .where(eq(agents.id, owner.agentId));
      await db.insert(forkSpawnAttempts).values({
        ...owner,
        rootAttemptId: owner.attemptId,
        repoExpiries: [],
        sourceSessionId: "source",
        sourceAgentId: owner.agentId,
        runtimeCommandId: crypto.randomUUID(),
        state: "dispatching",
      });
      await completeForkContext(db, owner.runtimeId, {
        attemptId: owner.attemptId,
        agentId: owner.agentId,
      });
      await rejectForkContextsForRuntime(db, owner.runtimeId);
      expect((await db.select().from(forkSpawnAttempts))[0]?.state).toBe("dispatching");
      const hint = hints.register(owner.attemptId, 5_000);
      await expect(waitForForkContext(db, owner, hint.settled, Date.now() - 1)).rejects.toThrow(
        "timed out",
      );
      await db
        .update(forkSpawnAttempts)
        .set({ state: "superseded" })
        .where(eq(forkSpawnAttempts.attemptId, owner.attemptId));
      await expect(
        waitForForkContext(db, owner, hint.settled, Date.now() - 1),
      ).resolves.toBeUndefined();
      hint.release();
      expect(hints.count()).toBe(0);
    } finally {
      hints.clear();
      await destroyTestDatabase(pglite);
    }
  });
});

it("uses the absolute deadline after its local hint settles", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  const a = createDevServerWaiter();
  const hint = a.register("exact-boundary", 1000);
  const read = vi.fn(() => Promise.resolve(null));
  let settled = false;
  const result = pollRuntimeCompletion(read, hint.settled, 2000).then((value) => {
    settled = true;
    return value;
  });
  try {
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    a.wake("exact-boundary");
    await vi.waitFor(() => {
      expect(read.mock.calls.length).toBeGreaterThan(1);
    });
    expect(settled).toBe(false);
    now.mockReturnValue(2000);
    expect(await result).toBeNull();
    expect(a.count()).toBe(0);
  } finally {
    now.mockReturnValue(2000);
    hint.release();
    await result;
    now.mockRestore();
  }
});
