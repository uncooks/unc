/**
 * Initiator runtime routing: `selectInitiatorRuntime`, Slack materialization of
 * `runtimeRouting = 'initiator'` loops, direct first start and pinned wake demand.
 */
import { agents, members, pendingAgentInputs, runtimes, tasks, users } from "@/server/db/schema";
import { clearSlackSelfIdentityCache } from "@/server/integrations/slack/echo";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { SLACK_CORE, createSlackCoreHarness, slackCoreMessage } from "../helpers/slack-core";

vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { acceptCommandWithAck, checkedCommandWithAckMock } =
    await import("../helpers/runtime-command-mocks");
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return {
    ...currentRuntimeConnectionMock(actual, { isRuntimeConnected: vi.fn(() => false) }),
    sendCommandWithAck: checkedCommandWithAckMock(acceptCommandWithAck),
    DEFAULT_COMMAND_TIMEOUT_MS: 5000,
  };
});

import { resolveTaskRoleConfigs, selectInitiatorRuntime } from "@/server/engine/initiator-runtime";
import { claimTaskCloseTransition } from "@/server/engine/close-transition";
import { sendCommandWithAck } from "@/server/runtime/connection";
import { hasRuntimeDueWork } from "@/server/runtime/idle";
import { resolveTaskState } from "@/server/task-state/resolve";
import { runGuardedReopenCommand } from "@/server/task-state/terminal-writers";

const CODEX_ONLY = [
  { id: "codex" as const, name: "Codex", models: [{ efforts: [], id: "gpt-5" }] },
];

beforeEach(() => {
  process.env.VITEST = "true";
  process.env.UNC_PUBLIC_URL = "https://unc.test";
  clearSlackSelfIdentityCache();
  vi.mocked(sendCommandWithAck).mockClear();
});

let database: Awaited<ReturnType<typeof createTestDatabase>> | undefined;
afterEach(async () => {
  if (database) await destroyTestDatabase(database.pglite);
  database = undefined;
});

async function openDb(): Promise<TestDb> {
  database = await createTestDatabase();
  return database.db;
}

async function dedicatedRuntime(
  db: TestDb,
  owner: { accountId: string; userId: string },
  opts: {
    id: string;
    status: "connected" | "idle" | "disconnected";
    availableAdapters?: (typeof runtimes.$inferInsert)["availableAdapters"];
  },
): Promise<string> {
  const { runtimeId } = await createTestRuntime(db, {
    accountId: owner.accountId,
    assigneeUserId: owner.userId,
    id: opts.id,
    name: opts.id,
    ...(opts.availableAdapters ? { availableAdapters: opts.availableAdapters } : {}),
  });
  if (opts.status === "connected") await connectTestRuntime(db, runtimeId);
  else if (opts.status === "idle")
    await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
  return runtimeId;
}

/** Make the candidate host another user's Dedicated runtime. */
async function foreignDedicatedHost(
  db: TestDb,
  accountId: string,
  runtimeId: string,
): Promise<string> {
  const otherUserId = ulid();
  await db
    .insert(users)
    .values({ id: otherUserId, name: "other", email: `other-${otherUserId}@test.local` });
  await db.insert(members).values({
    id: ulid(),
    organizationId: accountId,
    userId: otherUserId,
    role: "member",
    createdAt: new Date(),
  });
  await db
    .update(runtimes)
    .set({
      accountId,
      assigneeUserId: otherUserId,
      name: "other-runtime",
    })
    .where(eq(runtimes.id, runtimeId));
  return otherUserId;
}

type Harness = Awaited<ReturnType<typeof createSlackCoreHarness>>;

async function initiatorHarness(db: TestDb): Promise<Harness> {
  const f = await createSlackCoreHarness(db, {
    fake: { replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [slackCoreMessage()] } },
  });
  await f.publishSeed("mention", {}, { runtimeRouting: "initiator" });
  return f;
}

async function mention(f: Harness, ts: string = SLACK_CORE.rootTs) {
  const event = slackCoreMessage({ ts });
  f.seedRemoteMessage(event);
  const known = new Set((await f.createdTasks()).map((task) => task.id));
  await f.receive(event);
  await f.inboxPass();
  await f.flushAfter();
  const task = (await f.createdTasks()).find((row) => !known.has(row.id));
  if (!task) throw new Error("mention task missing");
  return task;
}

async function loadTask(db: TestDb, taskId: string) {
  const [task] = await db.select().from(tasks).where(eq(tasks.id, taskId));
  if (!task) throw new Error("task missing");
  return task;
}

describe("selectInitiatorRuntime", () => {
  it("prefers a connected compatible runtime, falls back to an asleep one, and skips incompatible ones", async () => {
    const db = await openDb();
    const s = await scaffoldTask(db, { withWorker: false, taskStatus: "created" });
    await dedicatedRuntime(db, s, {
      id: "r-a-codex",
      status: "connected",
      availableAdapters: CODEX_ONLY,
    });
    await dedicatedRuntime(db, s, { id: "r-b-idle", status: "idle" });
    await dedicatedRuntime(db, s, { id: "r-c-live", status: "connected" });
    await dedicatedRuntime(db, s, { id: "r-0-offline", status: "disconnected" });
    const roleConfigs = await resolveTaskRoleConfigs(db, await loadTask(db, s.taskId));
    if (roleConfigs === null) throw new Error("role configs missing");
    const select = () =>
      selectInitiatorRuntime(db, { accountId: s.accountId, userId: s.userId, roleConfigs });
    expect((await select())?.id).toBe("r-c-live");
    await db.update(runtimes).set({ status: "disconnected" }).where(eq(runtimes.id, "r-c-live"));
    expect((await select())?.id).toBe("r-b-idle");
    await db.delete(runtimes).where(eq(runtimes.assigneeUserId, s.userId));
    expect(await select()).toBeNull();
  });
});

describe("initiator-routed Slack materialization", () => {
  it("pins a compatible idle Dedicated runtime and starts immediately without a queue", async () => {
    const db = await openDb();
    const f = await initiatorHarness(db);
    try {
      const own = await dedicatedRuntime(db, f.scaffold, { id: "own-idle", status: "idle" });
      const task = await mention(f);
      expect(task).toMatchObject({
        runtimeId: own,

        autoStartRequestedAt: null,
        createdBy: f.scaffold.userId,
      });
      expect((await resolveTaskState(db, task.id))?.phase).not.toBe("setup");
    } finally {
      f.dispose();
    }
  });
  it.each([
    "Shared fallback",
    "foreign Dedicated",
    "incompatible Dedicated",
    "disconnected Dedicated",
  ])("refuses creation without an eligible initiator runtime: %s", async (kind) => {
    const db = await openDb();
    const f = await initiatorHarness(db);
    try {
      if (kind === "foreign Dedicated")
        await foreignDedicatedHost(db, f.scaffold.accountId, f.runtimeId);
      if (kind === "incompatible Dedicated")
        await dedicatedRuntime(db, f.scaffold, {
          id: "own-missing",
          status: "connected",
          availableAdapters: CODEX_ONLY,
        });
      if (kind === "disconnected Dedicated")
        await dedicatedRuntime(db, f.scaffold, { id: "own-offline", status: "disconnected" });
      f.seedRemoteMessage(slackCoreMessage());
      await f.receive(slackCoreMessage());
      await f.inboxPass();
      await f.flushAfter();
      expect(await f.createdTasks()).toEqual([]);
      const { integrationInboxDeliveries } = await import("@/server/db/schema");
      expect((await db.select().from(integrationInboxDeliveries))[0]).toMatchObject({
        decision: "refused",
        reason: "initiator_runtime_unavailable",
      });
    } finally {
      f.dispose();
    }
  });
});

describe("setup failure kernel edges", () => {
  async function failFrom(db: TestDb, taskStatus: "created" | "planning") {
    const s = await scaffoldTask(db, { withWorker: false, taskStatus });
    await claimTaskCloseTransition(db, s.taskId, {
      status: "failed",
      cause: "runtime",
      ingress: "scheduler",
      commandId: `test:fail:${s.taskId}`,
      failureReason: "No runtime can run this task",
    });
    const closed = await resolveTaskState(db, s.taskId);
    if (closed?.phase !== "closed") throw new Error("task did not close");
    const reopen = (toPhase: "setup" | "plan") =>
      runGuardedReopenCommand(db, {
        taskId: s.taskId,
        terminalEventId: closed.transitionId,
        commandId: `test:reopen:${toPhase}:${s.taskId}`,
        expectedRevision: closed.revision,
        ingress: "browser",
        actionOwner: { ownerKind: "task", ownerId: null },
        proposal: { type: "retry_error", toPhase },
      });
    return { s, reopen };
  }

  it("retries a setup failure back to setup only", async () => {
    const db = await openDb();
    const { s, reopen } = await failFrom(db, "created");
    await expect(reopen("plan")).rejects.toThrow("not eligible for the requested reopen");
    await reopen("setup");
    expect((await resolveTaskState(db, s.taskId))?.phase).toBe("setup");
  });

  it("never retries a plan failure to setup", async () => {
    const db = await openDb();
    const { s, reopen } = await failFrom(db, "planning");
    await expect(reopen("setup")).rejects.toThrow("not eligible for the requested reopen");
    await reopen("plan");
    expect((await resolveTaskState(db, s.taskId))?.phase).toBe("plan");
  });
});

describe("conversation input on an asleep pinned runtime", () => {
  it.each(["idle_ttl", "dormancy_park"] as const)(
    "a thread follow-up to a parked (%s) coordinator is due work for its runtime",
    async (stopReason) => {
      const db = await openDb();
      const f = await initiatorHarness(db);
      try {
        const own = await dedicatedRuntime(db, f.scaffold, { id: "own-idle", status: "idle" });
        await connectTestRuntime(db, own);
        const task = await mention(f);
        expect(task.runtimeId).toBe(own);
        const [coordinator] = await db
          .select()
          .from(agents)
          .where(and(eq(agents.taskId, task.id), eq(agents.roleId, f.scaffold.coordinatorRoleId)));
        if (!coordinator) throw new Error("Coordinator missing after routed first start");
        expect(coordinator.runtimeId).toBe(own);
        await db
          .update(agents)
          .set({ state: "unknown", pid: null, intentionalStopAt: new Date(), stopReason })
          .where(eq(agents.id, coordinator.id));
        await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, own));
        await db.delete(pendingAgentInputs);
        expect(await hasRuntimeDueWork(db, own)).toBe(false);
        const reply = slackCoreMessage({
          type: "message",
          ts: "1800000001.000100",
          thread_ts: SLACK_CORE.rootTs,
          text: "one follow-up",
        });
        f.seedRemoteMessage(reply);
        await f.receive(reply, "EVFOLLOWUP");
        await f.inboxPass();
        await f.flushAfter();
        expect(
          await db
            .select({ id: pendingAgentInputs.id })
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.targetAgentId, coordinator.id)),
        ).toHaveLength(1);
        expect(await hasRuntimeDueWork(db, own)).toBe(true);
        expect(await hasRuntimeDueWork(db, f.runtimeId)).toBe(false);
      } finally {
        f.dispose();
      }
    },
  );
});
