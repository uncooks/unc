import { answerQuestionAsUser } from "@/server/engine/todos";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { beforeEach, describe, expect, it, afterEach, vi } from "vitest";
import { integrationOutbox, pendingAgentInputs, taskChannels, todos } from "@/server/db/schema";
import { formatAskUserReply } from "@/server/engine/messages";
import { mcpAskUser } from "@/server/engine/todo-create";
import type { TestDb } from "../helpers/db";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import type { FakeSlackClient } from "../helpers/fake-slack";
import { createFakeSlackClient } from "../helpers/fake-slack";
import type { ScaffoldResult } from "../helpers/fixtures";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import type { UiQuestionFixture } from "../helpers/ui-question-fixture";
import { uiQuestionFixture } from "../helpers/ui-question-fixture";

describe("ask_user in the unc UI is unaffected by the Slack path", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"] | undefined;

  beforeEach(async () => {
    await destroyTestDatabase(pglite);
    ({ db, pglite } = await createTestDatabase());
    return async () => {
      await destroyTestDatabase(pglite);
      pglite = undefined;
    };
  });

  async function unboundTask(): Promise<{
    s: ScaffoldResult;
    fake: FakeSlackClient;
  }> {
    const s = await scaffoldTask(db);
    const fake = createFakeSlackClient();
    return { s, fake };
  }

  it("makes no Slack call at all on a task with no binding", async () => {
    const { s, fake } = await unboundTask();

    await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
      user: "user_testuser",
      questions: [{ content: "Ship it?" }],
    });

    expect(fake.calls).toEqual([]);
  });

  it("keeps the todo shape the question panel reads", async () => {
    const { s } = await unboundTask();

    const { id: seq, todoId } = await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
      user: "user_testuser",
      questions: [
        { content: "Which approach?", choices: ["rewrite", "patch"] },
        { content: "By when?" },
      ],
    });

    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    expect(row).toBeDefined();
    expect(row?.seq).toBe(seq);
    expect(row?.kind).toBe("question");
    expect(row?.targetType).toBe("user");

    expect(row?.targetUser).toBe("testuser");
    expect(row?.targetUserId).toBe(s.userId);
    expect(row?.completed).toBe(false);

    expect(row?.content).toBe("2 questions from coordinator");
    expect(row?.questions).toEqual([
      { content: "Which approach?", choices: ["rewrite", "patch"] },
      { content: "By when?" },
    ]);
    expect(row?.choices).toEqual(["rewrite", "patch"]);
  });

  it("still answers from the web: completed once, attributed to the answerer, delivered to the asker", async () => {
    const { s, fake } = await unboundTask();

    const { todoId, id: todoSeq } = await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
      user: "user_testuser",
      questions: [{ content: "Ship it?" }],
    });

    await answerQuestionAsUser(db, {
      todoSeq,
      answers: ["yes, ship it"],

      userWire: "user_someone_else",
      taskId: s.taskId,
    });

    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    expect(row?.completed).toBe(true);
    expect(row?.resolution).toBe("yes, ship it");

    const queued = await db
      .select()
      .from(pendingAgentInputs)
      .where(
        and(
          eq(pendingAgentInputs.taskId, s.taskId),
          eq(pendingAgentInputs.targetAgentId, s.coordinator.id),
        ),
      );
    const answerLine = queued.find((q) => q.kind === "question_answered");
    expect(answerLine?.payload).toContain(
      `[question #${String(row?.seq ?? 0)} answered] by user_someone_else: `,
    );
    expect(answerLine?.payload).toContain("yes, ship it");

    expect(fake.calls).toEqual([]);
  });

  it("refuses a second answer to the same question", async () => {
    const { s } = await unboundTask();
    const { todoId, id: todoSeq } = await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
      user: "user_testuser",
      questions: [{ content: "Ship it?" }],
    });

    await answerQuestionAsUser(db, {
      todoSeq,
      answers: ["first"],
      userWire: "user_testuser",
      taskId: s.taskId,
    });
    await expect(
      answerQuestionAsUser(db, {
        todoSeq,
        answers: ["second"],
        userWire: "user_testuser",
        taskId: s.taskId,
      }),
    ).rejects.toThrow(/already completed/i);

    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    expect(row?.resolution).toBe("first");
  });

  it("is refused to workers", async () => {
    const s = await scaffoldTask(db);
    await expect(
      mcpAskUser(db, buildMcpSession(s, "worker"), {
        user: "user_testuser",
        questions: [{ content: "Ship it?" }],
      }),
    ).rejects.toThrow(/coordinators and the runtime manager only/i);
  });

  it("refuses an unknown handle without minting a todo", async () => {
    const s = await scaffoldTask(db);
    const before = await db.select().from(todos).where(eq(todos.taskId, s.taskId));
    await expect(
      mcpAskUser(db, buildMcpSession(s, "coordinator"), {
        user: `user_nobody-${ulid().slice(0, 8)}`,
        questions: [{ content: "Ship it?" }],
      }),
    ).rejects.toThrow(/user not found/i);
    const after = await db.select().from(todos).where(eq(todos.taskId, s.taskId));
    expect(after.length).toBe(before.length);
  });
});

let core: UiQuestionFixture | undefined;
afterEach(async () => {
  await core?.cleanup();
  core = undefined;
  vi.restoreAllMocks();
});
describe("questions with an attached Slack conversation", () => {
  for (const provider of ["slack", "github"] as const) {
    it(`keeps a new ${provider}-attached question local and merges after attachments change`, async () => {
      core = await uiQuestionFixture();
      const f = core;
      await f.db
        .update(taskChannels)
        .set({
          provider,
          kind: provider === "slack" ? "thread" : "pr_comment",
        })
        .where(eq(taskChannels.id, f.channel.id));
      const created = await mcpAskUser(f.db, f.session, {
        user: "user_testuser",
        questions: [{ content: "First local question?" }],
        replace: true,
      });
      expect(formatAskUserReply(created)).not.toMatch(/Slack|delivery|queued|card/i);
      expect(created).not.toHaveProperty("channelNoticeQueued");
      await f.db
        .update(taskChannels)
        .set({ status: "closed", result: false })
        .where(eq(taskChannels.id, f.channel.id));
      const merged = await mcpAskUser(f.db, f.session, {
        user: "user_testuser",
        questions: [{ content: "Second local question?" }],
      });
      expect(merged).toMatchObject({
        todoId: created.todoId,
        outcome: { kind: "merged", addedCount: 1, totalCount: 2 },
      });
      expect(formatAskUserReply(merged)).not.toMatch(/Slack|delivery|queued|card/i);
      await answerQuestionAsUser(f.db, {
        taskId: f.s.taskId,
        todoSeq: created.id,
        userId: f.s.userId,
        userWire: "user_testuser",
        answers: ["Yes", "Tomorrow"],
      });
      expect(
        (await f.db.select().from(todos).where(eq(todos.id, created.todoId)))[0],
      ).toMatchObject({
        completed: true,
      });
      expect(
        await f.db.select().from(integrationOutbox).where(eq(integrationOutbox.taskId, f.s.taskId)),
      ).toEqual([]);
      expect(f.fake.callsTo("chat.postMessage")).toEqual([]);
      expect(f.fake.callsTo("chat.update")).toEqual([]);
    });
  }
  it("keeps question and answer in the task UI without mirroring", async () => {
    core = await uiQuestionFixture();
    await core.drain();
    await answerQuestionAsUser(core.db, {
      taskId: core.s.taskId,
      todoSeq: (await core.todo())?.seq,
      userWire: "user_testuser",
      answers: ["Yes"],
    });
    await core.drain();
    expect(await core.todo()).toMatchObject({ completed: true, resolution: "Yes" });
    expect(
      (await core.ops()).filter((op) =>
        /^(question-notice:|question-answer:|slack-question-card:)/.test(op.idempotencyKey),
      ),
    ).toEqual([]);
    expect(core.fake.callsTo("chat.postMessage")).toEqual([]);
    expect(core.fake.callsTo("chat.update")).toEqual([]);
  });
});
