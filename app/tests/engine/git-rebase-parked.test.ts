import { updateTaskPolicy } from "../helpers/fixtures";
import { projectRepoSelection } from "@/server/engine/repo";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { agents, events, pendingAgentInputs, projects, tasks } from "@/server/db/schema";
import { requestGitRebase } from "@/server/trpc/routers/task-orchestration";
import { taskRouter } from "@/server/trpc/routers/task";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import type { AppDb } from "@/server/db/client";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, { runtimeHasCapability: vi.fn(() => true) });
});
vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { acceptRuntimeCommand, checkedRuntimeCommandMock } =
    await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock(acceptRuntimeCommand) };
});
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { isRuntimeConnected } from "@/server/runtime/connection";

beforeEach(() => {
  process.env.VITEST = "true";
  vi.mocked(sendRuntimeCommand).mockClear();
  vi.mocked(isRuntimeConnected).mockReturnValue(true);
});

async function parked(db: AppDb, kind: "regular" | "goal" = "regular") {
  const s = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
  const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
  await updateTaskPolicy(db, s.taskId, { runtimeId, kind, baseBranch: "old-base" });
  await db
    .update(agents)
    .set({
      runtimeId,
      state: "unknown",
      pid: null,
      stoppedAt: new Date(),
      intentionalStopAt: new Date(),
      stopReason: "idle_ttl",
    })
    .where(eq(agents.id, s.coordinator.id));
  const [task] = await db.select().from(tasks).where(eq(tasks.id, s.taskId));
  const [project] = await db
    .select(projectRepoSelection())
    .from(projects)
    .where(eq(projects.id, s.projectId));
  if (!task || !project) throw new Error("missing git action owner");
  return { s, task, project };
}

function ctx(db: AppDb, s: ScaffoldResult) {
  return {
    db,
    session: {
      session: {
        id: "git-parked-session",
        userId: s.userId,
        expiresAt: new Date(Date.now() + 86400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "Test",
        email: "parked@example.com",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

async function queuedChat(db: AppDb, s: ScaffoldResult) {
  const [chat] = await db
    .select()
    .from(events)
    .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "UserChat")));
  const [input] = await db
    .select()
    .from(pendingAgentInputs)
    .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
  expect(chat).toMatchObject({ agentId: s.coordinator.id, source: "user" });
  expect(input).toMatchObject({
    triggeringEventId: chat?.id,
    interruptAfterInput: true,
    dispatchClaimedAt: null,
  });
  expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
    "FetchRepo",
  ]);
  return input;
}

describe("git actions for a parked coordinator", () => {
  it("prefetches the pinned repo and durably queues interrupting UserChat without addressing the missing process", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, task, project } = await parked(db);
      await expect(requestGitRebase(db, { project, task, userId: s.userId })).resolves.toEqual({
        baseBranch: "old-base",
      });
      const input = await queuedChat(db, s);
      expect(input?.payload).toContain("origin/old-base");
      expect(
        (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)))[0]?.state,
      ).toBe("unknown");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("persists an amended goal base after the parked coordinator input is queued", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await parked(db, "goal");
      const caller = taskRouter.createCaller(ctx(db, s));
      await expect(
        caller.amendGoalBase({
          projectId: s.projectId,
          taskId: s.taskId,
          baseBranch: " new-base ",
        }),
      ).resolves.toMatchObject({ baseBranch: "new-base" });
      const input = await queuedChat(db, s);
      expect(input?.payload).toContain("origin/new-base");
      expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.baseBranch).toBe(
        "new-base",
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the goal base when coordinator input is refused after the prefetch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s } = await parked(db, "goal");
      await db.update(agents).set({ stopReason: "retired" }).where(eq(agents.id, s.coordinator.id));
      const caller = taskRouter.createCaller(ctx(db, s));
      await expect(
        caller.amendGoalBase({ projectId: s.projectId, taskId: s.taskId, baseBranch: "new-base" }),
      ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
      expect((await db.select().from(tasks).where(eq(tasks.id, s.taskId)))[0]?.baseBranch).toBe(
        "old-base",
      );
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map(([, command]) => command.type)).toEqual([
        "FetchRepo",
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an Dedicated host in another account before recording coordinator input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, task, project } = await parked(db);
      const { runtimes } = await import("@/server/db/schema");
      const foreign = await scaffoldTask(db);
      await db
        .update(runtimes)
        .set({ accountId: foreign.accountId, assigneeUserId: s.userId })
        .where(eq(runtimes.id, task.runtimeId ?? ""));
      await expect(requestGitRebase(db, { project, task, userId: s.userId })).rejects.toMatchObject(
        { code: "FORBIDDEN" },
      );
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an offline prefetch before recording coordinator input", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { s, task, project } = await parked(db);
      vi.mocked(isRuntimeConnected).mockReturnValue(false);
      await expect(requestGitRebase(db, { project, task, userId: s.userId })).rejects.toMatchObject(
        { code: "PRECONDITION_FAILED" },
      );
      expect(vi.mocked(sendRuntimeCommand)).not.toHaveBeenCalled();
      expect(
        await db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.taskId, s.taskId)),
      ).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
