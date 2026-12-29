import { sqlProfileFixture } from "./sql-profile/context";
import { prepareLoopSeed } from "@/server/integrations/routing/metadata-authority";
import type { AppDb } from "@/server/db/client";
import type { SlackModalPendingAnswerJson } from "@/server/db/json-types";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import type { Tx } from "@/server/task-state/tx";
import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  externalIdentities,
  integrationOutbox,
  projectLoops,
  taskChannels,
  tasks,
  todos,
  users,
} from "@/server/db/schema";
import { seedLoops } from "@/server/integrations/slack/loop-seeds";
import { ensureRoutingProviders } from "@/server/integrations/routing/providers";
import { mcpAskUser } from "@/server/engine/todo-create";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { createTestDatabase, destroyTestDatabase } from "./db";
import { buildMcpSession, scaffoldTask } from "./fixtures";
import { seedSlackIntegration } from "./slack";
import { createFakeSlackClient, type FakeSlackOptions } from "./fake-slack";

export const uiQuestionFixtureOnDb = sqlProfileFixture(
  "uiQuestionFixtureOnDb",
  uiQuestionFixtureOnDbImpl,
);

async function uiQuestionFixtureOnDbImpl(
  db: AppDb,
  options: FakeSlackOptions = {},
  scope: {
    privateOrigin?: boolean;
    side?: boolean;
    otherSide?: boolean;
    webOnly?: boolean;
    choices?: string[];
    loopSource?: boolean;
  } = {},
) {
  const s = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
  const integration = await seedSlackIntegration(db, s, { integration: { appId: "A1" } });
  await db.insert(externalIdentities).values({
    id: randomUUID(),
    accountId: s.accountId,
    provider: "slack",
    externalWorkspaceId: "T1",
    externalUserId: "UTEST",
    userId: s.userId,
    provenance: "admin_mapping",
  });
  const fake = createFakeSlackClient({
    trackPostedMessages: true,
    replies: { "C1:1.0": [{ ts: "1.0", user: "UTEST", text: "Question source" }] },
    members: { C1: ["UTEST", integration.integration.botUserId] },
    users: { UTEST: { id: "UTEST", name: "testuser", team_id: "T1" } },
    authTest: { user_id: integration.integration.botUserId, team_id: "T1" },
    ...options,
  });
  setSlackRoutingClientFactory(() => fake);
  let loopRevisionId: string | undefined;
  if (scope.loopSource) {
    ensureRoutingProviders();
    const target = {
      connection: {
        accountId: s.accountId,
        provider: "slack" as const,
        connectionKey: integration.integration.id,
      },
      projectId: s.projectId,
      createdBy: s.userId,
    };
    await db.transaction(async (tx) => {
      await prepareLoopSeed(tx, target);
      await seedLoops(tx, target);
    });
    const [loop] = await db
      .select()
      .from(projectLoops)
      .where(eq(projectLoops.systemKey, `slack:${integration.integration.id}:mention`));
    if (!loop?.currentRevisionId) throw new Error("source loop missing");
    loopRevisionId = loop.currentRevisionId;
  }
  const [insertedChannel] = await db
    .insert(taskChannels)
    .values({
      taskId: s.taskId,
      provider: "slack",
      kind: "thread",
      logicalKey: randomUUID(),
      loopRevisionId,
      coordinates: { installationId: integration.integration.id, channel: "C1", thread_ts: "1.0" },
      result: !scope.webOnly,
      accessRevision: integration.integration.accessRevision,
      bindingRevision: integration.binding.bindingRevision,
    })
    .returning();
  if (!insertedChannel) throw new Error("channel missing");
  const channel = insertedChannel;
  if (scope.privateOrigin) {
    await db.insert(taskChannels).values({
      taskId: s.taskId,
      provider: "slack",
      kind: "dm",
      logicalKey: "origin-private",
      coordinates: {
        installationId: integration.integration.id,
        channel: "D_ORIGIN",
        thread_ts: "3.0",
        ownerProviderUserId: "UTEST",
      },
      privacy: "private",
      ownerUserId: s.userId,
      result: true,
      accessRevision: integration.integration.accessRevision,
      bindingRevision: integration.binding.bindingRevision,
    });
    await db
      .update(tasks)
      .set({
        integrationOriginChannelKey: "origin-private",
        automaticResultChannelKey: "origin-private",
      })
      .where(eq(tasks.id, s.taskId));
  }
  if (scope.side)
    await db.insert(taskChannels).values({
      taskId: s.taskId,
      provider: "slack",
      kind: "dm",
      logicalKey: "target-side",
      coordinates: {
        installationId: integration.integration.id,
        channel: "D_SIDE",
        thread_ts: "4.0",
        ownerProviderUserId: "UTEST",
      },
      privacy: "private",
      ownerUserId: s.userId,
      side: true,
      accessRevision: integration.integration.accessRevision,
      bindingRevision: integration.binding.bindingRevision,
    });
  if (scope.otherSide) {
    const userId = randomUUID();
    await db
      .insert(users)
      .values({ id: userId, name: "other", email: `${userId}@test.local`, emailVerified: true });
    await db.insert(taskChannels).values({
      taskId: s.taskId,
      provider: "slack",
      kind: "dm",
      logicalKey: "other-side",
      coordinates: {
        installationId: integration.integration.id,
        channel: "D_OTHER",
        thread_ts: "5.0",
        ownerProviderUserId: "UOTHER",
      },
      privacy: "private",
      ownerUserId: userId,
      side: true,
      accessRevision: integration.integration.accessRevision,
      bindingRevision: integration.binding.bindingRevision,
    });
  }
  const session = buildMcpSession(s, "coordinator");
  const ask = (content = "Ship it?", onDb: AppDb = db) =>
    mcpAskUser(onDb, session, {
      user: "user_testuser",
      questions: [{ content, ...(scope.choices ? { choices: scope.choices } : {}) }],
    });
  const result = await ask();
  const todoId = result.todoId;
  async function todo() {
    const [row] = await db.select().from(todos).where(eq(todos.id, todoId));
    if (!row) throw new Error("todo missing");
    return row;
  }
  async function ops() {
    return db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.channelId, channel.id))
      .orderBy(desc(integrationOutbox.createdAt));
  }
  async function drain(onDb: AppDb = db) {
    const job = createIntegrationOutboxDispatchJob(onDb);
    for (let pass = 0; pass < 8; pass++)
      for (const row of await job.claim(onDb, { limit: 32 })) await job.run(row);
  }
  const cleanup = () => {
    setSlackRoutingClientFactory();
  };
  return {
    db,
    s,
    integration,
    channel,
    fake,
    session,
    todoId,
    ask,
    todo,
    ops,
    drain,
    cleanup,
  };
}
export const uiQuestionFixture = sqlProfileFixture("uiQuestionFixture", uiQuestionFixtureImpl);

async function uiQuestionFixtureImpl(
  options: Parameters<typeof uiQuestionFixtureOnDb>[1] = {},
  scope: Parameters<typeof uiQuestionFixtureOnDb>[2] = {},
) {
  const { db, pglite } = await createTestDatabase();
  const fixture = await uiQuestionFixtureOnDb(db, options, scope);
  return {
    ...fixture,
    db,
    pglite,
    cleanup: async () => {
      fixture.cleanup();
      await destroyTestDatabase(pglite);
    },
  };
}
export type UiQuestionFixture = Awaited<ReturnType<typeof uiQuestionFixture>>;

/** Install a stored Slack answer as input to question admission and projection tests. */
export async function seedLegacyPendingAnswer(
  db: AppDb | Tx,
  opts: {
    todoId: string;
    answers: readonly string[];
    byUserId: string;
    byUserName: string;
    submittedAt?: Date;
  },
): Promise<SlackModalPendingAnswerJson> {
  const submittedAtMs = (opts.submittedAt ?? new Date()).getTime();
  const answer: SlackModalPendingAnswerJson = {
    answers: opts.answers,
    byUserId: opts.byUserId,
    byUserName: opts.byUserName,
    submittedAtMs,
    humanSubmittedAtMs: submittedAtMs,
    via: "slack",
  };
  const [row] = await db
    .update(todos)
    .set({ pendingAnswer: answer })
    .where(eq(todos.id, opts.todoId))
    .returning({ id: todos.id });
  if (!row) throw new Error("pending-answer fixture requires a todo");
  return answer;
}

/** Stage a legacy ownership stamp while a browser action waits on the task owner. */
export async function restampLegacyPendingAnswer(
  db: AppDb,
  opts: { taskId: string; todoId: string; observedAtMs: number; stamp: number },
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(eq(tasks.id, opts.taskId))
      .for(TASK_ROW_LOCK);
    const [row] = await tx
      .update(todos)
      .set({
        pendingAnswer: sql`jsonb_set(${todos.pendingAnswer}, '{submittedAtMs}', ${String(opts.stamp)}::jsonb)`,
      })
      .where(
        and(
          eq(todos.id, opts.todoId),
          eq(todos.taskId, opts.taskId),
          sql`(${todos.pendingAnswer} ->> 'submittedAtMs')::bigint = ${opts.observedAtMs}`,
        ),
      )
      .returning({ id: todos.id });
    if (!row) throw new Error("pending-answer fixture requires the observed stamp");
  });
}
