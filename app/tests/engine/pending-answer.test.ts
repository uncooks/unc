// W10 — the claim that makes a one-shot external answer survivable.
//
// This is the load-bearing part of the wave and it is pinned before any Slack
// code depends on it. The properties that matter are not "the helper writes a
// row": they are that exactly one of two concurrent submissions may go on to
// deliver, that a claim RETAINS the submitted answer so nothing has to be
// re-typed, and that a question already answered elsewhere cannot be claimed at
// all.
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { todos, userNotifications } from "@/server/db/schema";
import { mcpAskUser } from "@/server/engine/todo-create";
import { answerQuestionAsUser } from "@/server/engine/todos";
import {
  ANSWER_MAX_CHARS,
  claimPendingAnswer,
  classifyPendingAnswer,
  clearPendingAnswer,
  markPendingAnswerFlag,
  normalizeAnswer,
  takeOverPendingAnswer,
} from "@/server/engine/pending-answer";
import type { TaskEntityDependencySource } from "@/server/task-state/entity-dependencies";
import {
  TaskEntityMutationBoundary,
  type TaskEntityMutationCommit,
  type TaskEntitySingleMutation,
} from "@/server/task-state/entity-mutation";
import type { Tx } from "@/server/task-state/tx";
import { TaskOwnerMutationConflictError } from "@/server/task-state/owner-mutations";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { buildMcpSession, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

class SourceRecordingBoundary extends TaskEntityMutationBoundary {
  readonly sourceCalls: TaskEntityDependencySource[][] = [];

  constructor() {
    super({ store: getTaskEntityStore(), publish: () => undefined });
  }

  reset(): void {
    this.sourceCalls.length = 0;
  }

  override async mutateInTransaction<T>(
    tx: Tx,
    taskId: string,
    mutate: (tx: Tx) => Promise<TaskEntitySingleMutation<T>>,
  ): Promise<TaskEntityMutationCommit<T>> {
    void taskId;
    const mutation = await mutate(tx);
    this.sourceCalls.push([...mutation.sources]);
    return { value: mutation.value, installs: [] };
  }
}

describe("pending answer claim", () => {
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
  ): Promise<{ s: ScaffoldResult; todoId: string }> {
    const s = await scaffoldTask(db);
    const { todoId } = await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
      user: "user_testuser",
      questions,
    });
    return { s, todoId };
  }

  function claimArgs(todoId: string, answers: string[], byUserId: string) {
    return { todoId, answers, byUserId, byUserName: "testuser", via: "slack" as const };
  }

  it("claims an open unclaimed question and retains the answers positionally", async () => {
    const { s, todoId } = await question([
      { content: "Which?", choices: ["a", "b"] },
      { content: "When?" },
    ]);

    const result = await claimPendingAnswer(db, claimArgs(todoId, ["b", "friday"], s.userId));

    expect(result.status).toBe("claimed");
    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    // Retained EXACTLY as answerQuestionCore consumes them — one entry per
    // question, in order. That is what makes a resume reconstruct the call.
    expect(row?.pendingAnswer?.answers).toEqual(["b", "friday"]);
    expect(row?.pendingAnswer?.byUserId).toBe(s.userId);
    expect(row?.pendingAnswer?.via).toBe("slack");
    // The claim must not complete the todo — delivery has not happened yet.
    expect(row?.completed).toBe(false);
    const cards = await db
      .select()
      .from(userNotifications)
      .where(eq(userNotifications.taskId, s.taskId));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ subjectRef: `todo:${todoId}`, state: "pending" });
  });

  it("lets exactly one of two concurrent claims win", async () => {
    const { s, todoId } = await question();

    // Both submissions race for the same open todo. The conditional UPDATE is
    // the mutual exclusion; whichever loses must be told to stand down rather
    // than proceeding to deliver a second answer line.
    const [first, second] = await Promise.all([
      claimPendingAnswer(db, claimArgs(todoId, ["yes"], s.userId)),
      claimPendingAnswer(db, claimArgs(todoId, ["no"], s.userId)),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual(["claimed", "resume"]);

    // And the stored answer is the winner's, not a mix or the last writer's.
    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    const winner = first.status === "claimed" ? first : second;
    expect(row?.pendingAnswer?.answers).toEqual(
      winner.status === "claimed" ? winner.claim.answers : [],
    );
  });

  it("refuses to claim a question already answered elsewhere", async () => {
    const { s, todoId } = await question();

    // The web UI got there first — this is the race that would otherwise let a
    // losing Slack answer be published beside a different authoritative one.
    await answerQuestionAsUser(db, {
      todoId,
      answers: ["answered in unc"],
      userWire: "user_testuser",
      taskId: s.taskId,
    });

    const result = await claimPendingAnswer(db, claimArgs(todoId, ["answered in slack"], s.userId));

    expect(result.status).toBe("completed");
    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    // Nothing of the Slack submission was retained: it was never accepted.
    expect(row?.pendingAnswer).toBeNull();
    expect(row?.resolution).toBe("answered in unc");
    const cards = await db
      .select()
      .from(userNotifications)
      .where(eq(userNotifications.taskId, s.taskId));
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ subjectRef: `todo:${todoId}`, state: "resolved" });
    expect(cards[0]?.closedAt).not.toBeNull();
  });

  it("refuses a claim whose answers were built for the list before a merge", async () => {
    const { s, todoId } = await question();
    // The modal was opened on one question; the coordinator appended a second
    // before it was submitted.
    await mcpAskUser(db, buildMcpSession(s, "coordinator"), {
      user: "user_testuser",
      questions: [{ content: "And when?" }],
    });

    const stale = await claimPendingAnswer(db, claimArgs(todoId, ["yes"], s.userId));

    expect(stale.status).toBe("free");
    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    expect(row?.pendingAnswer).toBeNull();
    const fresh = await claimPendingAnswer(db, claimArgs(todoId, ["yes", "friday"], s.userId));
    expect(fresh.status).toBe("claimed");
  });

  it("refuses a local answer when a merge commits between its read and its claim", async () => {
    const { s, todoId } = await question();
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
        todoId,
        answers: ["yes"],
        userWire: "user_testuser",
        taskId: s.taskId,
      }),
    ).rejects.toBeInstanceOf(TaskOwnerMutationConflictError);

    expect(merges).toBe(1);
    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    expect(row).toMatchObject({ completed: false, resolution: null, questions: merged });
  });

  it("classifies the four states off the row", async () => {
    const { s, todoId } = await question();

    // open + null
    expect((await classifyPendingAnswer(db, todoId)).status).toBe("free");

    // open + set — accepted, delivery unfinished
    await claimPendingAnswer(db, claimArgs(todoId, ["yes"], s.userId));
    const claimed = await classifyPendingAnswer(db, todoId);
    expect(claimed.status).toBe("resume");
    if (claimed.status === "resume") expect(claimed.claim.answers).toEqual(["yes"]);

    // closed + set — delivered, record unfinished. Still resumable: the
    // finishing steps are idempotent and one of them has not run.
    await db.update(todos).set({ completed: true }).where(eq(todos.id, todoId));
    expect((await classifyPendingAnswer(db, todoId)).status).toBe("resume");

    // closed + null — done
    await clearPendingAnswer(db, {
      todoId,
      submittedAtMs: claimed.status === "resume" ? claimed.claim.submittedAtMs : 0,
    });
    expect((await classifyPendingAnswer(db, todoId)).status).toBe("completed");
  });

  it("reports a missing todo rather than inventing one", async () => {
    expect((await classifyPendingAnswer(db, "01JQNOTATODOATALL0000000")).status).toBe("gone");
  });

  it("clears only the claim it was given, never a newer one", async () => {
    const { s, todoId } = await question();
    const first = await claimPendingAnswer(db, claimArgs(todoId, ["first"], s.userId));
    if (first.status !== "claimed") throw new Error("expected claim");

    // The first attempt died before clearing; a later submission was accepted
    // after the claim was released. A stale clear must not delete THAT one —
    // it would drop an accepted answer nobody would ever see again.
    await clearPendingAnswer(db, { todoId, submittedAtMs: first.claim.submittedAtMs });
    const second = await claimPendingAnswer(db, claimArgs(todoId, ["second"], s.userId));
    if (second.status !== "claimed") throw new Error("expected second claim");

    const stale = await clearPendingAnswer(db, {
      todoId,
      submittedAtMs: first.claim.submittedAtMs,
    });
    expect(stale).toBe(false);
    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    expect(row?.pendingAnswer?.answers).toEqual(["second"]);
  });

  it("strips control characters and bounds the stored answer", () => {
    // A Slack input's `max_length` is a rendering hint, not a guarantee about
    // what arrives, and this text ends up in an agent's PTY.
    expect(normalizeAnswer("a\u0000b\u001fc")).toBe("a b c");
    expect(normalizeAnswer("  padded\r\nline  ")).toBe("padded\nline");
    // Tab and newline are ordinary formatting in a multiline input.
    expect(normalizeAnswer("keep\tthe\ttabs")).toBe("keep\tthe\ttabs");
    const long = normalizeAnswer("x".repeat(ANSWER_MAX_CHARS + 500));
    expect(long.length).toBe(ANSWER_MAX_CHARS);
    expect(long.endsWith("…")).toBe(true);
  });

  it("normalises on the way into the claim, not only at the boundary", async () => {
    const { s, todoId } = await question();
    await claimPendingAnswer(db, claimArgs(todoId, ["dirty\u0007answer"], s.userId));
    const [row] = await db.select().from(todos).where(eq(todos.id, todoId)).limit(1);
    expect(row?.pendingAnswer?.answers).toEqual(["dirty answer"]);
  });

  it("declares sources only for claim changes visible in browser projections", async () => {
    const { s, todoId } = await question();
    const boundary = new SourceRecordingBoundary();
    const claimed = await claimPendingAnswer(
      db,
      {
        ...claimArgs(todoId, ["yes"], s.userId),
        now: () => new Date(100),
      },
      { boundary },
    );
    if (claimed.status !== "claimed") throw new Error("expected claim");
    expect(boundary.sourceCalls).toEqual([["todos.questions"]]);

    boundary.reset();
    await markPendingAnswerFlag(
      db,
      { todoId, submittedAtMs: claimed.claim.submittedAtMs, flag: "attempted" },
      { boundary },
    );
    expect(boundary.sourceCalls).toEqual([[]]);

    boundary.reset();
    const takenOver = await takeOverPendingAnswer(
      db,
      { todoId, observed: claimed.claim, now: () => new Date(200) },
      { boundary },
    );
    expect(takenOver?.submittedAtMs).toBe(200);
    expect(boundary.sourceCalls).toEqual([[]]);

    boundary.reset();
    expect(await clearPendingAnswer(db, { todoId, submittedAtMs: 200 }, { boundary })).toBe(true);
    expect(boundary.sourceCalls).toEqual([["todos.questions"]]);

    const completedClaim = await claimPendingAnswer(
      db,
      {
        ...claimArgs(todoId, ["still yes"], s.userId),
        now: () => new Date(300),
      },
      { boundary },
    );
    if (completedClaim.status !== "claimed") throw new Error("expected second claim");
    await db.update(todos).set({ completed: true }).where(eq(todos.id, todoId));

    boundary.reset();
    expect(await clearPendingAnswer(db, { todoId, submittedAtMs: 300 }, { boundary })).toBe(true);
    expect(boundary.sourceCalls).toEqual([[]]);
  });
});
