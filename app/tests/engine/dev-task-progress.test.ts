import { mockFixtureGitProbe } from "../helpers/verified-git-execution";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { eq } from "drizzle-orm";

import { agents, pendingAgentInputs, taskStates } from "@/server/db/schema";

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => true),
}));

vi.mock("@/server/engine/lifecycle", async () => ({
  ...(await vi.importActual<typeof import("@/server/engine/lifecycle")>(
    "@/server/engine/lifecycle",
  )),
  executeSpawnWorker: vi.fn(() => Promise.resolve()),
  buildCoordinatorInitialPrompt: vi.fn(() => Promise.resolve("prompt")),
}));

vi.mock("@/server/mcp/auth", () => ({
  signMcpJwt: vi.fn(() => Promise.resolve("jwt")),
  getMcpJwtSecret: vi.fn(() => "secret"),
}));

vi.mock("@/server/engine/delivery", async () => ({
  ...(await vi.importActual<typeof import("@/server/engine/delivery")>("@/server/engine/delivery")),
  deliverOrQueueToAgent: vi.fn(() => Promise.resolve({ outcome: "queued" as const })),
}));

import { seedDevTaskHandoff } from "@/server/e2e/dev-task-handoff-seed";

import { claimTaskCloseTransition } from "@/server/engine/close-transition";

import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";

import { scaffoldDevTaskHandoff } from "../helpers/dev-task";

import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";

import { ulid } from "ulid";

beforeEach(() => {
  process.env.VITEST = "true";
});

async function createHandoff(db: TestDb, key = "progress") {
  const f = await scaffoldDevTaskHandoff(db);
  const result = await seedDevTaskHandoff(db, f.session, {
    target_project_id: f.target.projectId,
    workflow_id: f.target.workflowId,
    idempotency_key: key,
    title: "Implement visible handoff",
    brief: "brief",
  });
  return { ...f, result };
}

async function seedPendingTarget(db: TestDb, fixture: Awaited<ReturnType<typeof createHandoff>>) {
  const [coordinator] = await db
    .insert(agents)
    .values({
      taskId: fixture.result.taskId,
      roleId: fixture.target.coordinatorRoleId,
      state: "unknown",
      pid: null,
      agentConfig: { type: "claude", model: "sonnet" },
      worktreePath: "/terminal-pending",
      branchName: "terminal-pending",
      wireName: "coordinator",
      instanceIndex: 1,
    })
    .returning({ id: agents.id, executionGeneration: agents.executionGeneration });
  if (!coordinator) throw new Error("coordinator missing");
  return coordinator;
}
describe("dev-task progress projection", () => {
  it.each(["completed", "cancelled"] as const)(
    "purges pending input when a task becomes %s",
    async (status) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await createHandoff(db, `terminal-purge-${status}`);
        await db
          .update(taskStates)
          .set({ phase: "execute" })
          .where(eq(taskStates.taskId, f.result.taskId));
        const coordinator = await seedPendingTarget(db, f);
        await db.transaction((tx) =>
          insertPendingAgentInput(
            tx,
            {
              id: ulid(),
              taskId: f.result.taskId,
              targetAgentId: coordinator.id,
              payload: "owed before terminal",
              kind: "review_notice",
              notificationId: `terminal-purge-${status}:${f.result.taskId}`,
            },
            { emit: { kind: "review_notice" } },
          ),
        );

        await claimTaskCloseTransition(db, f.result.taskId, {
          status,
          cause: "user",
          commandId: `terminal-purge-${status}:${f.result.taskId}`,
          ingress: "browser",
        });

        expect(
          await db
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.taskId, f.result.taskId)),
        ).toEqual([]);
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("retains pending input when a task fails", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await createHandoff(db, "failed-retains-pending");
      await db
        .update(taskStates)
        .set({ phase: "execute" })
        .where(eq(taskStates.taskId, f.result.taskId));
      const coordinator = await seedPendingTarget(db, f);
      const pendingId = ulid();
      await db.transaction((tx) =>
        insertPendingAgentInput(
          tx,
          {
            id: pendingId,
            taskId: f.result.taskId,
            targetAgentId: coordinator.id,
            payload: "owed across failure",
            kind: "review_notice",
            notificationId: `failed-retains-pending:${f.result.taskId}`,
          },
          { emit: { kind: "review_notice" } },
        ),
      );

      await claimTaskCloseTransition(db, f.result.taskId, {
        status: "failed",
        cause: "runtime",
        commandId: `failed-retains-pending:${f.result.taskId}`,
        ingress: "scheduler",
      });

      expect(
        await db
          .select({ id: pendingAgentInputs.id })
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.taskId, f.result.taskId)),
      ).toEqual([{ id: pendingId }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

import { scaffoldSlackHandoffCard } from "../helpers/dev-task";
import { armHandoffStarted, materializeHandoffNotices } from "@/server/engine/handoff-notices";
import { taskHandoffs, integrationOutbox, slackHandoffCards } from "@/server/db/schema";
import { renderSlackHandoffCard } from "@/server/integrations/slack/handoff-render";
import { WORK_OBJECT_ENTITY_MAX_BYTES } from "@/server/integrations/slack/block-text";
import { isJsonObject } from "@/lib/json-value";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { afterEach } from "vitest";

afterEach(() => {
  setSlackRoutingClientFactory();
  vi.unstubAllEnvs();
});
describe("core handoff progress cards", () => {
  it("posts Starting once and redraws Started in place with the entity and repair marker", async () => {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.test");
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldSlackHandoffCard(db);
      await materializeHandoffNotices(db, f.handoff.id);
      await f.drain();
      const posted = f.fake.callsTo("chat.postMessage");
      expect(posted).toHaveLength(1);
      expect(JSON.stringify(posted[0]?.args)).toContain("Starting on dev-runtime");
      expect(posted[0]?.args).toMatchObject({
        metadata: { event_type: "unc_outbox" },
        entities: [{ external_ref: { id: f.result.taskId, type: "dev_task" } }],
      });
      await db.transaction((tx) => armHandoffStarted(tx, f.result.taskId));
      await materializeHandoffNotices(db, f.handoff.id);
      await f.drain();
      const [started] = await db
        .select()
        .from(taskHandoffs)
        .where(eq(taskHandoffs.id, f.handoff.id));
      expect(started?.progressPhase).toBe("started");
      const [card] = await db
        .select()
        .from(slackHandoffCards)
        .where(eq(slackHandoffCards.handoffId, f.handoff.id));
      expect(f.fake.callsTo("chat.update").at(-1)?.args).toMatchObject({
        ts: card?.messageTs,

        metadata: { event_type: "unc_outbox" },
        entities: [{ external_ref: { id: f.result.taskId, type: "dev_task" } }],
      });
      expect(JSON.stringify(f.fake.callsTo("chat.update").at(-1)?.args)).toContain("Started");
      const ops = await db.select().from(integrationOutbox);
      await db.transaction((tx) => armHandoffStarted(tx, f.result.taskId));
      await materializeHandoffNotices(db, f.handoff.id);
      await f.drain();
      expect(await db.select().from(integrationOutbox)).toEqual(ops);
      expect(f.fake.callsTo("chat.postMessage")).toHaveLength(1);
      expect(JSON.stringify(f.fake.callsTo("chat.update").at(-1)?.args)).toContain("Started");
      expect(f.fake.callsTo("chat.update")).toHaveLength(1);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("arming one target leaves another recorded handoff byte-identical", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const f = await scaffoldSlackHandoffCard(db, "first");
      const other = await scaffoldSlackHandoffCard(db, "other");
      const before = (
        await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, other.handoff.id))
      )[0];
      await db.transaction((tx) => armHandoffStarted(tx, f.result.taskId));
      expect(
        (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, other.handoff.id)))[0],
      ).toEqual(before);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
  it("bounds optional details and renders status without a public URL", () => {
    const rendered = renderSlackHandoffCard({
      targetTaskId: "target",
      number: 1,
      title: "x".repeat(10000),
      url: "https://unc.test/task/1",
      status: "started",
      summary: "y".repeat(10000),
    });
    expect(rendered.text.length).toBeLessThan(300);
    expect(
      JSON.stringify(rendered.entity?.entity_payload.fields?.description).length,
    ).toBeLessThanOrEqual(3100);
    const multibyte = renderSlackHandoffCard({
      targetTaskId: "target",
      number: 1,
      title: "Task",
      url: "https://unc.test/task/1",
      status: "started",
      summary: "漢🙂".repeat(2000),
    });
    expect(Buffer.byteLength(JSON.stringify(multibyte.entity))).toBeLessThanOrEqual(
      WORK_OBJECT_ENTITY_MAX_BYTES,
    );
    const kept = multibyte.entity?.entity_payload.fields?.description;
    expect(
      kept !== undefined &&
        isJsonObject(kept) &&
        typeof kept.value === "string" &&
        kept.value.endsWith("…"),
    ).toBe(true);
    const fallback = renderSlackHandoffCard({
      targetTaskId: "target",
      number: 1,
      title: "Task",
      url: null,
      status: "backlog",
      summary: "Summary",
    });
    expect(fallback.entity).toBeNull();
    expect(fallback.text).toContain("Summary");
  });
});

import { startRoutedTask } from "@/server/engine/routed-task-start";
import { taskRouter } from "@/server/trpc/routers/task";
import { actionCredentials } from "../helpers/action-envelope";
describe("first-start handoff progress producers", () => {
  it.each(["scheduler", "browser"] as const)(
    "%s first start advances exactly the recorded handoff and redraws its card",
    async (surface) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const f = await scaffoldSlackHandoffCard(db, "first-start-" + surface);
        await mockFixtureGitProbe();
        await materializeHandoffNotices(db, f.handoff.id);
        await f.drain();
        const [before] = await db
          .select()
          .from(slackHandoffCards)
          .where(eq(slackHandoffCards.handoffId, f.handoff.id));
        if (!before?.messageTs) throw new Error("starting card missing");
        if (surface === "scheduler")
          expect(await startRoutedTask(db, f.result.taskId)).toBe("started");
        else {
          const now = new Date(),
            caller = taskRouter.createCaller({
              db,
              session: {
                session: {
                  id: ulid(),
                  userId: f.source.userId,
                  token: "test",
                  createdAt: now,
                  updatedAt: now,
                  expiresAt: new Date(now.getTime() + 60000),
                  activeOrganizationId: f.source.accountId,
                },
                user: {
                  id: f.source.userId,
                  name: "testuser",
                  email: "test@test.local",
                  emailVerified: true,
                  image: null,
                  createdAt: now,
                  updatedAt: now,
                },
              },
            });
          const input = {
            projectId: f.target.projectId,
            taskId: f.result.taskId,
            runtimeId: f.runtimeId,
            adapterType: "claude" as const,
            model: "sonnet",
            effort: "default" as const,
            ...(await actionCredentials(
              db,
              f.result.taskId,
              "start_task",
              "core-progress-browser",
            )),
          };
          await caller.spawnCoordinator(input);
          const state = (
            await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id))
          )[0];
          await caller.spawnCoordinator(input);
          expect(
            (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
          ).toEqual(state);
        }
        expect(
          (await db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0]
            ?.progressPhase,
        ).toBe("started");
        await materializeHandoffNotices(db, f.handoff.id);
        await f.drain();
        expect(f.fake.callsTo("chat.postMessage")).toHaveLength(1);
        expect(JSON.stringify(f.fake.callsTo("chat.update").at(-1)?.args)).toContain("Started");
        expect(f.fake.callsTo("chat.update").at(-1)?.args).toMatchObject({ ts: before.messageTs });
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});
