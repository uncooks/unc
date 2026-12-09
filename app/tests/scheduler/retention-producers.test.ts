import { createSlackCoreMention } from "../helpers/slack-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, projects, taskChannels, tasks, taskSubscriptions } from "@/server/db/schema";
import { projectRouter } from "@/server/trpc/routers/project";
import { repointProjectRepository } from "@/server/git/webhook-setup";
import { projectRepoSelection } from "@/server/engine/repo";
import { closeTaskChannel } from "@/server/integrations/outbound/channels";
import { armConversationRetention } from "@/server/scheduler/due-work-producers";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { seedSlackTaskChannel } from "../helpers/slack";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import {
  expectRetentionRollback,
  retentionContext,
  failRetentionProducerCommit,
} from "../helpers/retention-due-work";

vi.mock("@/server/git/validate-project-credentials", async (original) => ({
  ...(await original<typeof import("@/server/git/validate-project-credentials")>()),
  validateProjectGitCredentials: vi.fn(() => Promise.resolve({ login: null, email: null })),
}));
vi.mock("@/server/engine/agent-execution-repo", async (original) => ({
  ...(await original<typeof import("@/server/engine/agent-execution-repo")>()),
  invalidateAgentExecutionTargets: vi.fn(() => Promise.resolve()),
}));
let db: TestDb, pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  vi.restoreAllMocks();
  await destroyTestDatabase(pglite);
});
async function parked() {
  const f = await scaffoldTask(db, { withWorker: false, taskStatus: "running" });
  const { runtimeId } = await createTestRuntime(db, { accountId: f.accountId });
  await connectTestRuntime(db, runtimeId);
  const at = new Date(Date.now() - 100 * 86400000),
    anchor = new Date(at.getTime() - 1);
  await updateTaskPolicy(db, f.taskId, {
    kind: "collab",
    deliveryCode: "not_required",
    origin: "channel",
    dormantReleasedAt: null,
    dormancyStartedAt: anchor,
  });
  await db
    .update(agents)
    .set({ state: "unknown", runtimeId, pid: null })
    .where(eq(agents.taskId, f.taskId));
  const owners = await db.select().from(agents).where(eq(agents.taskId, f.taskId));
  expect(
    await applyDormancyPark(db, { taskId: f.taskId, now: at, anchor, agents: owners }),
  ).toMatchObject({ parked: true });
  return f;
}
describe("core retention demand from owner writers", () => {
  it("closes only the selected channel and its continuation subscription atomically, without concluding its task", async () => {
    const core = await createSlackCoreMention(db);
    const f = { ...core.scaffold, taskId: core.task.id };
    const channel = core.channel;
    const peer = await seedSlackTaskChannel(db, f, { channel: "C2", ts: "2.0" });
    const [sub] = await db
      .select()
      .from(taskSubscriptions)
      .where(eq(taskSubscriptions.channelId, channel.id));
    if (!sub) throw new Error("continuation missing");
    const id = sub.id;
    await expectRetentionRollback(db, (tx) => closeTaskChannel(tx, channel.id, "channel_archived"));
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channel.id)))[0]?.status,
    ).toBe("active");
    await db.transaction((tx) => closeTaskChannel(tx, channel.id, "channel_archived"));
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, channel.id)))[0],
    ).toMatchObject({ status: "closed" });
    expect(
      (await db.select().from(taskChannels).where(eq(taskChannels.id, peer.id)))[0]?.status,
    ).toBe("active");
    expect(
      (await db.select().from(taskSubscriptions).where(eq(taskSubscriptions.id, id)))[0],
    ).toMatchObject({ status: "closed", closureReason: "channel_archived" });
  });
  it("re-arms task-owned demand without replacing an earlier deadline or active claim, and rolls back", async () => {
    const f = await parked(),
      past = new Date(1),
      until = new Date(Date.now() + 60000);
    await db
      .update(tasks)
      .set({
        conversationRetentionDueAt: past,
        conversationRetentionClaimToken: "active",
        conversationRetentionClaimUntil: until,
      })
      .where(eq(tasks.id, f.taskId));
    await expectRetentionRollback(db, (tx) =>
      armConversationRetention(tx, f.taskId, { dueAt: new Date(2) }),
    );
    await db.transaction((tx) => armConversationRetention(tx, f.taskId, { dueAt: new Date(2) }));
    expect((await db.select().from(tasks).where(eq(tasks.id, f.taskId)))[0]).toMatchObject({
      conversationRetentionDueAt: past,
      conversationRetentionClaimToken: "active",
      conversationRetentionClaimUntil: until,
    });
  });
  it.each(["project.update", "repository-repoint"] as const)(
    "%s commits policy and task deadlines together on shorten and lengthen",
    async (path) => {
      const f = await parked();
      const edit = async (days: number, writer = db) => {
        if (path === "project.update")
          return projectRouter
            .createCaller(retentionContext(writer, f))
            .update({ id: f.projectId, conversationRetentionOverrideDays: days });
        const [project] = await writer
          .select(projectRepoSelection())
          .from(projects)
          .where(eq(projects.id, f.projectId));
        if (!project) throw new Error("project missing");
        return repointProjectRepository(
          writer,
          project,
          {
            repoUrl: `https://github.com/retention/repo-${days}.git`,
            conversationRetentionOverrideDays: days,
          },
          () => Promise.resolve(),
        );
      };
      const future = new Date(Date.now() + 365 * 86400000);
      await db
        .update(tasks)
        .set({ conversationRetentionDueAt: null })
        .where(eq(tasks.id, f.taskId));
      const broken = failRetentionProducerCommit(
        db,
        async (tx) =>
          (await tx.select().from(tasks).where(eq(tasks.id, f.taskId)))[0]
            ?.conversationRetentionDueAt != null,
      );
      await expect(edit(7, broken)).rejects.toThrow("retention producer rollback");
      expect(
        (await db.select().from(projects).where(eq(projects.id, f.projectId)))[0]
          ?.conversationRetentionOverrideDays,
      ).toBeNull();
      expect(
        (await db.select().from(tasks).where(eq(tasks.id, f.taskId)))[0]
          ?.conversationRetentionDueAt,
      ).toBeNull();
      for (const days of [7, 180]) {
        await db
          .update(tasks)
          .set({ conversationRetentionDueAt: days === 7 ? null : future })
          .where(eq(tasks.id, f.taskId));
        await edit(days);
        const row = (await db.select().from(tasks).where(eq(tasks.id, f.taskId)))[0];
        expect(row?.conversationRetentionDueAt?.getTime()).toBeLessThan(future.getTime());
        expect(
          (await db.select().from(projects).where(eq(projects.id, f.projectId)))[0]
            ?.conversationRetentionOverrideDays,
        ).toBe(days);
      }
    },
  );
});
