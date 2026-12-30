import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { todos } from "@/server/db/schema";
import { mcpAskUser } from "@/server/engine/todo-create";
import { answerQuestionAsUser } from "@/server/engine/todos";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutations";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

describe("answer admission against question changes", () => {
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

  async function question(
    questions: { content: string; choices?: string[] }[] = [{ content: "Ship it?" }],
  ): Promise<{ s: ScaffoldResult; todoId: string; todoSeq: number }> {
    const s = await scaffoldTask(db);
    const { todoId, id: todoSeq } = await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
      user: "user_testuser",
      questions,
    });
    return { s, todoId, todoSeq };
  }

  it("refuses a local answer when a merge commits between its read and its claim", async () => {
    const { s, todoId, todoSeq } = await question();
    const merged = [{ content: "Ship it?" }, { content: "And when?" }];
    let transactions = 0;
    let merges = 0;
    // `answerQuestionAsUser` opens the asker's counter reset first, then the
    // core reads and renders the old list and opens its claim. Commit the
    // merge right before that second transaction.
    const racing = Object.create(db) as TestDb;
    racing.transaction = (async (...args: Parameters<TestDb["transaction"]>) => {
      transactions += 1;
      if (transactions === 2) {
        merges += 1;
        await db
          .update(todos)
          .set({ questions: merged, content: "2 questions from coordinator" })
          .where(eq(todos.id, todoId));
      }
      return db.transaction(...args);
    }) as TestDb["transaction"];

    await expect(
      answerQuestionAsUser(racing, {
        todoSeq,
        answers: ["yes"],
        userWire: "user_testuser",
        taskId: s.taskId,
      }),
    ).rejects.toBeInstanceOf(TaskOwnerMutationConflictError);

    expect(merges).toBe(1);
    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    expect(row).toMatchObject({ completed: false, resolution: null, questions: merged });
  });
});
