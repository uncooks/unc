import { describe, expect, it, beforeEach } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, artifacts, events, gitPushRequests, tasks } from "@/server/db/schema";
import { pushCoordinator, pushCoordinatorIfDirty } from "@/server/engine/push";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { installTestCodeTarget } from "../helpers/code-target";
import { publicFailureReason } from "@/server/engine/chat-failure-copy";
import { scaffoldTask } from "../helpers/fixtures";

beforeEach(() => {
  process.env.VITEST = "true";
});

describe("pushCoordinatorIfDirty", () => {
  it("clean task → returns not-dirty, no artifact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await db.update(tasks).set({ dirty: false }).where(eq(tasks.id, s.taskId));

      const result = await pushCoordinatorIfDirty(db, s.taskId);
      expect(result).toEqual({ started: false, reason: "not-dirty" });

      const arts = await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId));
      expect(arts).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("dirty task, runtime disconnected → refuses before claiming dirty", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));

      const result = await pushCoordinatorIfDirty(db, s.taskId);
      // No runtime attached in this scaffold → refuse with runtime-disconnected
      // or coordinator-no-runtime depending on fixture setup.
      expect(result).toMatchObject({ started: false });
      expect(await db.select().from(gitPushRequests)).toHaveLength(0);

      // dirty is untouched so a future attempt can retry
      const rows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(rows[0]?.dirty).toBe(true);

      const arts = await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId));
      expect(arts).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("concurrent callers without a runtime → none claims dirty", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await db.update(tasks).set({ dirty: true }).where(eq(tasks.id, s.taskId));

      const results = await Promise.all([
        pushCoordinatorIfDirty(db, s.taskId),
        pushCoordinatorIfDirty(db, s.taskId),
        pushCoordinatorIfDirty(db, s.taskId),
      ]);

      expect(results.every((r) => !r.started)).toBe(true);
      const rows = await db.select().from(tasks).where(eq(tasks.id, s.taskId)).limit(1);
      expect(rows[0]?.dirty).toBe(true);
      const arts = await db.select().from(artifacts).where(eq(artifacts.taskId, s.taskId));
      expect(arts.filter((a) => a.type === "branch-pushed")).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("push start refusals", () => {
  it("dedupes an actionable manual refusal per request and stays silent on benign auto refusals", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await db.update(agents).set({ runtimeId: null }).where(eq(agents.taskId, s.taskId));
      await db.update(tasks).set({ dirty: false, runtimeId: null }).where(eq(tasks.id, s.taskId));
      const requestId = crypto.randomUUID();
      for (const id of [requestId, requestId, crypto.randomUUID()]) {
        await expect(pushCoordinator(db, s.taskId, s.userId, id)).rejects.toThrow(
          "coordinator-no-runtime",
        );
      }
      expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({
        started: false,
        reason: "not-dirty",
      });
      const failures = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemPushFailed")));
      expect(failures.map((e) => e.payload)).toEqual([
        { type: "SystemPushFailed", reason: publicFailureReason("runtime_unavailable") },
        { type: "SystemPushFailed", reason: publicFailureReason("runtime_unavailable") },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("reports a repeated actionable auto start refusal once for unchanged evidence", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { coordinatorState: "idle", withWorker: false });
      await installTestCodeTarget(db, s.taskId);
      await db
        .update(tasks)
        .set({ dirty: true, codeTargetRemoteHeadSha: null })
        .where(eq(tasks.id, s.taskId));
      for (let i = 0; i < 2; i++)
        expect(await pushCoordinatorIfDirty(db, s.taskId)).toEqual({
          started: false,
          reason: "code_target_push_blocked",
        });
      const failures = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemPushFailed")));
      expect(failures).toMatchObject([
        {
          agentId: s.coordinator.id,
          payload: { reason: publicFailureReason("target_push_blocked") },
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
