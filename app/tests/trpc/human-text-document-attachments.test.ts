import { formatTaskRef } from "@/lib/unc-ref";
import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import { mintTaskEventId } from "@/server/engine/events";
import { events, taskAttachments, taskEffects, todos } from "@/server/db/schema";
import { grantDocumentAttachmentAsHuman } from "@/server/engine/document-attachments";
import { mcpAskUser, mcpRequestDocumentAccess } from "@/server/engine/todo-create";
import { taskOrchestrationRouter } from "@/server/trpc/routers/task-orchestration";
import { resolveTaskState } from "@/server/task-state/resolve";
import { toTaskAvailableAction } from "@/lib/task-state/presentation-dto";
import { documentAccessGrantAnswer } from "@/components/document-access-panel";
import { flushBackgroundWork } from "@/server/engine/background";
import type { TestDb } from "../helpers/db";
import { forwardProvideAnswersForTests } from "@/server/ui/connection";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { buildMcpSession, scaffoldTask } from "../helpers/fixtures";
import { attachedDocumentIds, citableDocument } from "../helpers/document-grant-fixtures";

type Forward = typeof forwardProvideAnswersForTests;

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await flushBackgroundWork();
  await cleanup?.();
  cleanup = undefined;
});

function fakeSocket() {
  const sent: object[] = [];
  const ws = {
    readyState: WebSocket.OPEN,
    send: vi.fn((data: string) => sent.push(JSON.parse(data) as object)),
    close: vi.fn(),
  };
  const socket: Parameters<Forward>[1] = ws as never;
  return { ws: socket, sent };
}

async function setup(withWorker = false) {
  const { db, pglite } = await createTestDatabase();
  cleanup = () => destroyTestDatabase(pglite);
  const s = await scaffoldTask(db, { withWorker });
  // No runtime holds this witness, so the dispatch itself fails after the grant.
  const witness: Parameters<Forward>[2] = {
    userId: s.userId,
    membershipId: "membership",
    accountId: s.accountId,
    projectId: s.projectId,
    taskId: s.taskId,
    agentId: s.coordinator.id,
    runtimeId: "no-runtime",
    executionGeneration: 1,
    turnIncarnationId: "no-incarnation",
    authority: {},
  } as never;
  return { db, s, witness };
}

describe("TUI free-text answers", () => {
  it("grant the documents they cite before the answer is dispatched", async () => {
    const { db, s, witness } = await setup();
    const cited = await citableDocument(db, s);
    const { ws } = fakeSocket();
    await forwardProvideAnswersForTests(db, ws, witness, s.userId, crypto.randomUUID(), [
      { type: "freeText", text: `Use ${cited.wire}` },
    ]);
    expect(await attachedDocumentIds(db, s.taskId)).toEqual([cited.id]);
  });

  it("retains a cited task in another project without a project link, but ignores quoted choices", async () => {
    const { db, s, witness } = await setup();
    const source = await scaffoldTask(db, { accountId: s.accountId, userId: s.userId });
    const skipped = await scaffoldTask(db, { accountId: s.accountId, userId: s.userId });
    const { ws } = fakeSocket();
    await forwardProvideAnswersForTests(db, ws, witness, s.userId, crypto.randomUUID(), [
      {
        type: "freeText",
        text: `Use ${formatTaskRef(source.projectSlug, 1)} and ignore \`${formatTaskRef(skipped.projectSlug, 1)}\`.`,
      },
    ]);
    const refs = await db
      .select({
        source: taskAttachments.retentionSourceTaskId,
        independent: taskAttachments.independent,
      })
      .from(taskAttachments)
      .where(and(eq(taskAttachments.taskId, s.taskId), eq(taskAttachments.kind, "task")));
    expect(refs).toEqual([{ source: source.taskId, independent: true }]);
  });

  it("refuse an unresolvable document ref without granting or dispatching", async () => {
    const { db, s, witness } = await setup();
    const cited = await citableDocument(db, s);
    const { ws, sent } = fakeSocket();
    const requestId = crypto.randomUUID();
    await forwardProvideAnswersForTests(db, ws, witness, s.userId, requestId, [
      { type: "freeText", text: `Use ${cited.wire} and ${cited.wire.replace(/\d+$/, "99999")}` },
    ]);
    expect(sent).toEqual([
      expect.objectContaining({ type: "ProvideAnswersAck", requestId, ok: false }),
    ]);
    expect(await attachedDocumentIds(db, s.taskId)).toEqual([]);
  });
});

describe("TUI free-text answer mentions", () => {
  async function agentState(db: TestDb, taskId: string, agentId: number, asking: boolean) {
    // Monotonic like runtime-appended rows: same-millisecond rows order by id.
    const id = mintTaskEventId();
    await db.insert(events).values({
      id,
      taskId,
      agentId,
      eventType: "AgentStateChanged",
      source: "runtime",
      payload: {
        type: "AgentStateChanged",
        agentId: String(agentId),
        state: asking
          ? {
              newState: "working",
              activity: {
                type: "asking_user",
                detail: [{ question: "Who?", header: "Q", options: [], multiSelect: false }],
              },
            }
          : { newState: "idle" },
      },
    } as never);
    return id;
  }

  async function routes(db: TestDb, taskId: string) {
    return db
      .select()
      .from(taskEffects)
      .where(and(eq(taskEffects.taskId, taskId), eq(taskEffects.effectKind, "chat_mention_route")));
  }

  function routeId(dialogEventId: string, userId: string, text: string) {
    return `tui-answer:${createHash("sha256")
      .update(JSON.stringify([dialogEventId, userId, text]))
      .digest("hex")}`;
  }

  async function answer(db: TestDb, witness: Parameters<Forward>[2], userId: string, text: string) {
    const { ws, sent } = fakeSocket();
    const requestId = crypto.randomUUID();
    await forwardProvideAnswersForTests(db, ws, witness, userId, requestId, [
      { type: "freeText", text },
    ]);
    await flushBackgroundWork();
    return sent;
  }

  it("arms the route before a failed dispatch and replays a retry of the same dialog", async () => {
    const { db, s, witness } = await setup(true);
    const opening = await agentState(db, s.taskId, s.coordinator.id, true);
    // A second asking_user row of the same dialog, the only one a collapsed replay keeps.
    await agentState(db, s.taskId, s.coordinator.id, true);
    const text = "[@worker](agent://worker) take this";
    const first = await answer(db, witness, s.userId, text);
    expect(first).toEqual([expect.objectContaining({ type: "ProvideAnswersAck", ok: false })]);
    const armed = await routes(db, s.taskId);
    expect(armed).toHaveLength(1);
    expect(armed[0]?.target).toBe(routeId(opening, s.userId, text));
    expect(armed[0]?.payload).toMatchObject({ surface: "tui_answer", mentionOnly: false });
    await answer(db, witness, s.userId, text);
    expect(await routes(db, s.taskId)).toHaveLength(1);
  });

  it("routes two dialogs answered with identical text separately", async () => {
    const { db, s, witness } = await setup(true);
    const text = "[@worker](agent://worker) take this";
    const firstDialog = await agentState(db, s.taskId, s.coordinator.id, true);
    await answer(db, witness, s.userId, text);
    await agentState(db, s.taskId, s.coordinator.id, false);
    const secondDialog = await agentState(db, s.taskId, s.coordinator.id, true);
    await answer(db, witness, s.userId, text);
    expect((await routes(db, s.taskId)).map((row) => row.target).sort()).toEqual(
      [routeId(firstDialog, s.userId, text), routeId(secondDialog, s.userId, text)].sort(),
    );
  });

  it("refuses a mention answer once the question closed", async () => {
    const { db, s, witness } = await setup(true);
    await agentState(db, s.taskId, s.coordinator.id, true);
    await agentState(db, s.taskId, s.coordinator.id, false);
    const sent = await answer(db, witness, s.userId, "[@worker](agent://worker)");
    expect(sent).toEqual([
      expect.objectContaining({ ok: false, error: "This question is no longer open" }),
    ]);
    expect(await routes(db, s.taskId)).toEqual([]);
  });

  it("forwards an existing-format answer without mentions untouched by routing", async () => {
    const { db, s, witness } = await setup(true);
    const sent = await answer(db, witness, s.userId, "plain answer");
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toMatchObject({ error: "This question is no longer open" });
    expect(await routes(db, s.taskId)).toEqual([]);
  });
});

describe("document access request answers", () => {
  async function world(withWorker = false) {
    const { db, pglite } = await createTestDatabase();
    cleanup = () => destroyTestDatabase(pglite);
    const s = await scaffoldTask(db, { withWorker, coordinatorState: "working" });
    const caller = taskOrchestrationRouter.createCaller({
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
          name: "testuser",
          email: "u@test.local",
          emailVerified: true,
          image: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
      },
    });
    const request = (refs: string[]) =>
      mcpRequestDocumentAccess(db, buildMcpSession(s, "coordinator"), {
        user: "user_testuser",
        refs,
        message: "Need these.",
      });
    const answer = async (
      todo: { id: number; todoId: string },
      text: string,
      expectedDocumentAccessVersion?: number,
    ) => {
      const state = await resolveTaskState(db, s.taskId);
      const found = state?.availableActions.find(
        (candidate) => candidate.kind === "answer_question" && candidate.ownerId === todo.todoId,
      );
      if (!found) throw new Error("answer action missing");
      await caller.answerUserQuestion({
        projectId: s.projectId,
        taskId: s.taskId,
        todoSeq: todo.id,
        commandId: ulid(),
        action: toTaskAvailableAction(found),
        answers: [text],
        ...(expectedDocumentAccessVersion !== undefined ? { expectedDocumentAccessVersion } : {}),
      });
      await flushBackgroundWork();
    };
    const attachment = async (documentId: string) => {
      const [row] = await db
        .select()
        .from(taskAttachments)
        .where(
          and(
            eq(taskAttachments.taskId, s.taskId),
            eq(taskAttachments.documentId, documentId),
            activeDocumentTaskAttachmentSql(taskAttachments),
          ),
        );
      return row;
    };
    const readGrant = (document: { id: string; revision: { id: string } }) =>
      grantDocumentAttachmentAsHuman(
        db,
        { projectId: s.projectId, userId: s.userId },
        {
          documentId: document.id,
          taskId: s.taskId,
          revisionId: document.revision.id,
          role: "dependency",
          agentAccess: "read",
        },
      );
    const systemInputs = async () =>
      (
        await db
          .select({ payload: events.payload })
          .from(events)
          .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInput")))
          .orderBy(events.id)
      ).map((event) => event.payload as { kind: string; text: string });
    return { db, s, request, answer, attachment, readGrant, systemInputs };
  }

  it("grants the checked documents with edit access and skips the unchecked one", async () => {
    const w = await world();
    const kept = await citableDocument(w.db, w.s);
    const dropped = await citableDocument(w.db, w.s);
    const todo = await w.request([kept.wire, dropped.wire]);

    await w.answer(todo, documentAccessGrantAnswer([kept.wire], ""), 1);

    expect(await attachedDocumentIds(w.db, w.s.taskId)).toEqual([kept.id]);
    expect(await w.attachment(kept.id)).toMatchObject({ agentAccess: "edit", role: "reference" });
    const [row] = await w.db.select().from(todos).where(eq(todos.id, todo.todoId));
    expect(row?.completed).toBe(true);
  });

  it("hands the coordinator's granted documents over in its answer, with no separate notice", async () => {
    const w = await world();
    const first = await citableDocument(w.db, w.s);
    const second = await citableDocument(w.db, w.s);
    const todo = await w.request([first.wire, second.wire]);

    await w.answer(todo, documentAccessGrantAnswer([first.wire, second.wire], ""), 1);

    const inputs = await w.systemInputs();
    expect(inputs.filter((payload) => payload.kind === "document_attachment_notice")).toEqual([]);
    const [answered] = inputs.filter((payload) => payload.kind === "question_answered");
    expect(answered?.text).toContain(first.wire);
    expect(answered?.text).toContain(second.wire);
  });

  it("keeps the notice when a worker asked, or when the answer is too long to arrive inline", async () => {
    const w = await world(true);
    const forWorker = await citableDocument(w.db, w.s);
    const asked = await mcpAskUser(w.db, buildMcpSession(w.s, "coordinator"), {
      user: "user_testuser",
      questions: [{ content: "Which doc?" }],
    });
    if (!w.s.worker) throw new Error("worker fixture is missing");
    // Only the coordinator asks through MCP; the answer goes to whoever the question names.
    await w.db
      .update(todos)
      .set({ createdByAgentId: w.s.worker.id })
      .where(eq(todos.id, asked.todoId));
    await w.answer(asked, `Use ${forWorker.wire}`);

    const longAnswer = await citableDocument(w.db, w.s);
    const coordinatorAsked = await mcpAskUser(w.db, buildMcpSession(w.s, "coordinator"), {
      user: "user_testuser",
      questions: [{ content: "Which doc, in detail?" }],
    });
    await w.answer(coordinatorAsked, `Use ${longAnswer.wire}. ${"Context. ".repeat(80)}`);

    const notices = (await w.systemInputs()).filter(
      (payload) => payload.kind === "document_attachment_notice",
    );
    expect(notices.map((notice) => notice.text)).toEqual([
      expect.stringContaining(`read ${forWorker.resultRef} for the attached document`),
      expect.stringContaining(`read ${longAnswer.resultRef} for the attached document`),
    ]);
  });

  it("upgrades a requested read attachment to edit, keeping its role and revision", async () => {
    const w = await world();
    const cited = await citableDocument(w.db, w.s);
    const granted = await w.readGrant(cited);
    const todo = await w.request([cited.wire]);

    await w.answer(todo, documentAccessGrantAnswer([cited.wire], ""), 1);

    expect(await w.attachment(cited.id)).toMatchObject({
      id: granted.attachment.id,
      role: "dependency",
      agentAccess: "edit",
      consumedRevisionId: cited.revision.id,
    });
    const changes = await w.db
      .select()
      .from(events)
      .where(
        and(eq(events.taskId, w.s.taskId), eq(events.eventType, "TaskDocumentAttachmentChanged")),
      );
    expect(changes.map((event) => (event.payload as { operation: string }).operation)).toContain(
      "access",
    );
  });

  it("leaves a read attachment alone when an ordinary question answer cites it", async () => {
    const w = await world();
    const cited = await citableDocument(w.db, w.s);
    await w.readGrant(cited);
    const asked = await mcpAskUser(w.db, buildMcpSession(w.s, "coordinator"), {
      user: "user_testuser",
      questions: [{ content: "Which doc?" }],
    });

    await w.answer(asked, `Use ${cited.wire}`);

    expect(await w.attachment(cited.id)).toMatchObject({ agentAccess: "read" });
  });

  it("does not grant a task ref copied from an agent-authored answer choice", async () => {
    const w = await world();
    const source = await scaffoldTask(w.db, { accountId: w.s.accountId, userId: w.s.userId });
    const ref = formatTaskRef(source.projectSlug, 1);
    const asked = await mcpAskUser(w.db, buildMcpSession(w.s, "coordinator"), {
      user: "user_testuser",
      questions: [{ content: "Which task?", choices: [ref, "None"] }],
    });
    await w.answer(asked, ref);
    const rows = await w.db
      .select()
      .from(taskAttachments)
      .where(and(eq(taskAttachments.taskId, w.s.taskId), eq(taskAttachments.kind, "task")));
    expect(rows).toEqual([]);
  });

  it("refuses an answer to a request the agent grew since it was rendered", async () => {
    const w = await world();
    const a = await citableDocument(w.db, w.s);
    const b = await citableDocument(w.db, w.s);
    const todo = await w.request([a.wire]);
    await w.request([b.wire]);

    await expect(w.answer(todo, documentAccessGrantAnswer([a.wire], ""), 1)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(w.answer(todo, documentAccessGrantAnswer([a.wire], ""))).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const [open] = await w.db.select().from(todos).where(eq(todos.id, todo.todoId));
    expect(open?.completed).toBe(false);
    expect(await attachedDocumentIds(w.db, w.s.taskId)).toEqual([]);

    await w.answer(todo, documentAccessGrantAnswer([a.wire, b.wire], ""), 2);
    expect((await attachedDocumentIds(w.db, w.s.taskId)).sort()).toEqual([a.id, b.id].sort());
  });
});
