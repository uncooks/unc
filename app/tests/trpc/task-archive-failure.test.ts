/**
 * `task.archiveFailure` is the failed-task Archive button. It is terminal: the
 * marker and agent retirement commit together under a stable projection origin.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, events, taskEffectOrigins, taskEffects, tasks } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import type { TestDb } from "../helpers/db";

vi.mock("@/server/engine/worktree-cleanup", async () => {
  const actual = await vi.importActual<typeof import("@/server/engine/worktree-cleanup")>(
    "@/server/engine/worktree-cleanup",
  );
  return { ...actual, cleanupTaskWorktrees: vi.fn(() => Promise.resolve()) };
});

import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { cleanupTaskWorktrees } from "@/server/engine/worktree-cleanup";
import { respawnAgent } from "@/server/engine/lifecycle";
import { armOriginKeyEffects, stableTaskEffectOriginKey } from "@/server/task-state/effects/arm";
import { resolveTaskState } from "@/server/task-state/resolve";
import { actionCredentials } from "../helpers/action-envelope";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(cleanupTaskWorktrees).mockClear();
});

function buildCtx(db: TestDb, s: Awaited<ReturnType<typeof scaffoldTask>>) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "test",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function failedTask(db: TestDb) {
  const s = await scaffoldTask(db, { taskStatus: "failed" });
  return { s, caller: taskOrchestrationRouter.createCaller(buildCtx(db, s)) };
}

describe("task.archiveFailure", () => {
  it("stamps the marker in the owner mutation that withdraws the action", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      const before = await resolveTaskState(db, s.taskId);
      expect(before?.availableActions.map((a) => a.kind)).toContain("archive_failure");

      const credentials = await actionCredentials(db, s.taskId, "archive_failure", "archive-once");
      await expect(
        caller.archiveFailure({ projectId: s.projectId, id: s.taskId, ...credentials }),
      ).resolves.toEqual({ ok: true });

      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task?.errorArchivedAt).toBeInstanceOf(Date);

      const after = await resolveTaskState(db, s.taskId);
      // Still a failure in history — archiving acknowledges it, it does not
      // rewrite what happened.
      expect(after).toMatchObject({ phase: "closed", outcome: "error" });
      expect(after?.revision).toBe(before?.revision);
      expect(after?.availableActions.map((a) => a.kind)).toEqual(["duplicate_as_new"]);
      expect(vi.mocked(cleanupTaskWorktrees)).toHaveBeenCalledTimes(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retires every agent on the task inside the command transaction", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      await caller.archiveFailure({
        projectId: s.projectId,
        id: s.taskId,
        ...(await actionCredentials(db, s.taskId, "archive_failure")),
      });
      const rows = await db.select().from(agents).where(eq(agents.taskId, s.taskId));
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row).toMatchObject({ state: "unknown", pid: null, stopReason: "archive_failure" });
        expect(row.intentionalStopAt).toBeInstanceOf(Date);
      }
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("replays a recorded commandId without a second owner mutation and refuses a fresh one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      const credentials = await actionCredentials(db, s.taskId, "archive_failure", "archive-twice");
      await caller.archiveFailure({ projectId: s.projectId, id: s.taskId, ...credentials });
      const countOrigins = async () =>
        (
          await db
            .select({ originKey: taskEffectOrigins.originKey })
            .from(taskEffectOrigins)
            .where(
              and(
                eq(taskEffectOrigins.taskId, s.taskId),
                eq(
                  taskEffectOrigins.originKey,
                  `projection:archive-failure:${credentials.commandId}`,
                ),
              ),
            )
        ).length;
      expect(await countOrigins()).toBe(1);

      await expect(
        caller.archiveFailure({ projectId: s.projectId, id: s.taskId, ...credentials }),
      ).resolves.toEqual({ ok: true });
      expect(await countOrigins()).toBe(1);
      // The replay still re-runs the runtime half, which is the point of it.
      expect(vi.mocked(cleanupTaskWorktrees)).toHaveBeenCalledTimes(2);

      await expect(
        caller.archiveFailure({
          projectId: s.projectId,
          id: s.taskId,
          ...credentials,
          commandId: "archive-again",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a command identity owned by another mutation before cleanup", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      const commandId = "archive-conflicting-origin";
      await db.transaction((tx) =>
        armOriginKeyEffects(
          tx,
          {
            taskId: s.taskId,
            originKey: stableTaskEffectOriginKey("projection", `archive-failure:${commandId}`),
            originCycle: 1,
          },
          [],
        ),
      );

      await expect(
        caller.archiveFailure({
          projectId: s.projectId,
          id: s.taskId,
          commandId,
          action: { kind: "archive_failure", ownerKind: "task", ownerId: null },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(vi.mocked(cleanupTaskWorktrees)).not.toHaveBeenCalled();
      const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
      expect(task?.errorArchivedAt).toBeNull();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects a running task and a successful closure", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const running = await scaffoldTask(db, { taskStatus: "running" });
      const runningCaller = taskOrchestrationRouter.createCaller(buildCtx(db, running));
      await expect(
        runningCaller.archiveFailure({
          projectId: running.projectId,
          id: running.taskId,
          commandId: "archive-running",
          action: {
            kind: "archive_failure",
            ownerKind: "task",
            ownerId: null,
          },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      const done = await scaffoldTask(db, {
        taskStatus: "completed",
        taskNumber: 2,
        taskSlug: "task-2",
        accountId: running.accountId,
        userId: running.userId,
      });
      const doneCaller = taskOrchestrationRouter.createCaller(buildCtx(db, done));
      await expect(
        doneCaller.archiveFailure({
          projectId: done.projectId,
          id: done.taskId,
          commandId: "archive-done",
          action: {
            kind: "archive_failure",
            ownerKind: "task",
            ownerId: null,
          },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(vi.mocked(cleanupTaskWorktrees)).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects any action kind other than the rendered archive one", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      await expect(
        caller.archiveFailure({
          projectId: s.projectId,
          id: s.taskId,
          ...(await actionCredentials(db, s.taskId, "duplicate_as_new")),
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a respawn afterwards and says how to carry on", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      await caller.archiveFailure({
        projectId: s.projectId,
        id: s.taskId,
        ...(await actionCredentials(db, s.taskId, "archive_failure")),
      });
      await expect(respawnAgent(db, s.coordinator.id)).rejects.toThrow(
        /archived after it failed; duplicate it to continue/,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses chat input before appending anything to the transcript", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      await caller.archiveFailure({
        projectId: s.projectId,
        id: s.taskId,
        ...(await actionCredentials(db, s.taskId, "archive_failure")),
      });
      await expect(
        caller.sendCoordinatorInput({
          projectId: s.projectId,
          taskId: s.taskId,
          text: "are you there",
          commandId: crypto.randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      const chat = await db
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserChat")));
      expect(chat).toHaveLength(0);
      expect(await resolveTaskState(db, s.taskId)).toMatchObject({
        phase: "closed",
        outcome: "error",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the runtime-input row but suppresses live recovery state on a closed task", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      const before = await resolveTaskState(db, s.taskId);
      if (before === null) throw new Error("task state missing");
      const effectId = "01JBQ8T2H3K4M5N6P7Q8R9S0TX";
      await db.insert(taskEffects).values({
        id: effectId,
        taskId: s.taskId,
        effectKind: "runtime_input",
        target: "stranded-input",
        runtimeId: "runtime-1",
        agentId: String(s.coordinator.id),
        executionGeneration: 0,
        originCycle: before.cycle,
        payload: { input: "still undelivered" },
      });
      const withEffect = await resolveTaskState(db, s.taskId);
      expect(withEffect?.pendingRuntimeInputEffectIds).toEqual([]);
      expect(withEffect?.availableActions.map((a) => a.kind)).not.toEqual(
        expect.arrayContaining([
          "resend_input_effect",
          "accept_input_effect_as_delivered",
          "discard_input_effect",
        ]),
      );

      await caller.archiveFailure({
        projectId: s.projectId,
        id: s.taskId,
        ...(await actionCredentials(db, s.taskId, "archive_failure")),
      });

      const after = await resolveTaskState(db, s.taskId);
      expect(after?.availableActions.map((a) => a.kind)).toEqual(["duplicate_as_new"]);
      expect(after?.pendingRuntimeInputEffectIds).toEqual([]);
      await expect(
        db.select({ id: taskEffects.id }).from(taskEffects).where(eq(taskEffects.id, effectId)),
      ).resolves.toEqual([{ id: effectId }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("tells the teardown which agents it just retired, so their processes are stopped", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      // A failed task whose worker is still working: the row the teardown will
      // read has already been flipped to `unknown` by the command, so without
      // the hand-off it would skip StopAgent and try to remove a worktree the
      // runtime still holds open.
      await db
        .update(agents)
        .set({ state: "working", pid: 4242 })
        .where(eq(agents.id, s.coordinator.id));

      const liveBefore = new Set(
        (await db.select().from(agents).where(eq(agents.taskId, s.taskId)))
          .filter((agent) => agent.state !== "unknown" || agent.pid !== null)
          .map((agent) => agent.id),
      );
      expect(liveBefore.has(s.coordinator.id)).toBe(true);

      await caller.archiveFailure({
        projectId: s.projectId,
        id: s.taskId,
        ...(await actionCredentials(db, s.taskId, "archive_failure")),
      });

      const call = vi.mocked(cleanupTaskWorktrees).mock.calls[0];
      expect(call?.[3]?.knownLiveAgentIds).toEqual(liveBefore);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still allows duplicate-as-new, which is the way out", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, caller } = await failedTask(db);
      await caller.archiveFailure({
        projectId: s.projectId,
        id: s.taskId,
        ...(await actionCredentials(db, s.taskId, "archive_failure")),
      });
      const state = await resolveTaskState(db, s.taskId);
      expect(state?.availableActions.map((a) => a.kind)).toEqual(["duplicate_as_new"]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
