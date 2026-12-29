import { removalPending } from "@/server/engine/agent-data-removal";
import * as publicationBatch from "@/server/replica/publication-batch";
import { browserPublications, installBrowserPublications } from "@/server/replica/browser";
import * as membershipAuthority from "@/server/ui/membership-authority";
import type { AppDb } from "@/server/db/client";
import { insertTaskEventRow, publishInsertedTaskEvent } from "@/server/engine/events";
import {
  drainTaskTelemetryPublications,
  enqueueTaskTelemetryPublication,
  flushTaskTelemetryPublications,
} from "@/server/engine/task-telemetry-publication";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import { publishUiTaskEvent, registerUiTaskSubscriber } from "@/server/ui/hub";
import { sessionAuthority } from "@/server/runtime/session-authority";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import { observeTestDatabase } from "../helpers/db";
import { runtimes, replicaPublicationRecoveries } from "@/server/db/schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy, buildMcpSession } from "../helpers/fixtures";
import { mcpAskUser } from "@/server/engine/todo-create";
import { actionCredentials } from "../helpers/action-envelope";
import { acceptConversationResult } from "../helpers/result-fixtures";
import { closeConversationAsMember } from "@/server/engine/conversation-close";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { agentDataRemovals, agents, taskStates, tasks, todos } from "@/server/db/schema";
import {
  commitOptionalTaskCardMutation,
  commitTaskCardMutation,
} from "@/server/task-state/card-publication";
import {
  committedTaskCard,
  productionTaskEntityMutationBoundary,
  publishCommittedTaskMutation,
  publishCommittedTaskMutationWithoutPreImage,
} from "@/server/engine/user-signals";
import { resolveTaskCard } from "@/server/engine/task-views";
import { taskCardWireFromProjection } from "@/server/task-state/card-projection";
import { registerUserSubscriber, resetUserHubForTests } from "@/server/ui/user-hub";
import { resetUiHubForTests } from "@/server/ui/hub";
import { parseUserSignalJson } from "../helpers/user-signals";
import { publishProjectWebhookResult } from "@/server/git/webhook-ingest";
import { emptyWebhookCoreResult } from "@/server/integrations/forge/state-result";
import type { WebSocket } from "ws";
import { appendAndProjectTaskLifecycle } from "@/server/lifecycle/projector";

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];
  closes: number[] = [];
  close(code: number): void {
    this.closes.push(code);
    this.readyState = 2;
  }
  send(data: string): void {
    this.sentMessages.push(data);
  }
}

function eventIds(socket: MockWebSocket): string[] {
  return socket.sentMessages.flatMap((text) => {
    const { id } = JSON.parse(text) as { id?: string };
    return id ? [id] : [];
  });
}

function asWs(socket: MockWebSocket): WebSocket {
  return socket as never as WebSocket;
}

describe("transactional task-card publication", () => {
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let db: TestDb;

  beforeEach(async () => {
    resetUserHubForTests();
    resetUiHubForTests();
    ({ db, pglite } = await createTestDatabase());
  });

  afterEach(async () => {
    await destroyTestDatabase(pglite);
  });

  it.each([
    { resident: "warm", pendingQuestion: false, runtimeRecorded: true },
    { resident: "cold", pendingQuestion: false, runtimeRecorded: true },
    { resident: "warm", pendingQuestion: true, runtimeRecorded: true },
    { resident: "cold", pendingQuestion: true, runtimeRecorded: true },
    { resident: "warm", pendingQuestion: false, runtimeRecorded: false },
  ] as const)(
    "publishes member close to task and user subscribers with a $resident resident and pendingQuestion=$pendingQuestion, runtimeRecorded=$runtimeRecorded",
    async ({ resident, pendingQuestion, runtimeRecorded }) => {
      const fixture = await scaffoldTask(db, {
        withWorker: false,
        coordinatorState: "idle",
      });
      const runtime = runtimeRecorded
        ? await createTestRuntime(db, { accountId: fixture.accountId })
        : null;
      await db
        .update(agents)
        .set(
          runtime
            ? { runtimeId: runtime.runtimeId }
            : {
                runtimeId: null,
                pid: 4321,
                worktreePath: "/checkout-without-runtime",
                stoppedAt: null,
              },
        )
        .where(eq(agents.id, fixture.coordinator.id));
      await updateTaskPolicy(db, fixture.taskId, {
        kind: "collab",
        origin: "channel",
        resultRequirement: "optional",
        deliveryCode: "not_required",
      });
      // Member Close needs an accepted Result; a checkpoint keeps the conversation open.
      await acceptConversationResult(db, fixture, `checkpoint-${resident}`);
      const question = pendingQuestion
        ? await mcpAskUser(db, buildMcpSession(fixture, "coordinator"), {
            user: "testuser",
            questions: [{ content: "Should this conversation continue?" }],
          })
        : null;
      if (question) {
        const [beforeQuestion] = await db.select().from(todos).where(eq(todos.id, question.todoId));
        expect(beforeQuestion).toMatchObject({ completed: false, resolution: null });
      }
      const boundary = productionTaskEntityMutationBoundary(db);
      await boundary.settleFill(
        db.transaction((tx) => boundary.fillInTransaction(tx, fixture.taskId)),
        fixture.taskId,
      );
      const before = getTaskEntityStore().get(fixture.taskId);
      expect(before?.entity).toMatchObject({
        phase: "execute",
        outcome: null,
        agentWorking: false,
      });
      if (resident === "cold") getTaskEntityStore().evict(fixture.taskId);
      const identity = {
        membershipId: fixture.membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
        projectId: fixture.projectId,
      };
      const userSocket = new MockWebSocket();
      const taskSocket = new MockWebSocket();
      const agentRows = await db.select().from(agents).where(eq(agents.taskId, fixture.taskId));
      const unsubscribeUser = registerUserSubscriber(identity, asWs(userSocket));
      const unsubscribeTask = registerUiTaskSubscriber(
        fixture.taskId,
        asWs(taskSocket),
        "verbose",
        identity,
      );
      try {
        await closeConversationAsMember(db, {
          projectId: fixture.projectId,
          taskId: fixture.taskId,
          userId: fixture.userId,
          ...(await actionCredentials(
            db,
            fixture.taskId,
            "close_conversation",
            `close-${resident}`,
          )),
        });
        const [committed] = await db.select().from(tasks).where(eq(tasks.id, fixture.taskId));
        const committedAgents = await db
          .select()
          .from(agents)
          .where(eq(agents.taskId, fixture.taskId));
        if (runtime) {
          expect(committedAgents).toEqual(agentRows);
          expect(await removalPending(db, runtime.runtimeId, fixture.coordinator.id)).toMatchObject(
            {
              scope: "checkout",
            },
          );
        } else {
          expect(committedAgents).toMatchObject([
            {
              runtimeId: null,
              state: "unknown",
              pid: null,
              worktreePath: "",
            },
          ]);
          expect(committedAgents[0]?.stoppedAt).toBeInstanceOf(Date);
          expect(
            await db
              .select()
              .from(agentDataRemovals)
              .where(eq(agentDataRemovals.agentId, fixture.coordinator.id)),
          ).toEqual([]);
        }
        expect(committed?.cardChangeSeq).toBeGreaterThan(before?.entity.version ?? 0);
        if (question) {
          const [closedQuestion] = await db
            .select()
            .from(todos)
            .where(eq(todos.id, question.todoId));
          expect(closedQuestion).toMatchObject({
            completed: true,
            resolution: "Task closed before a response was received.",
          });
          expect(closedQuestion?.completedAt).toBeInstanceOf(Date);
        }
        for (const socket of [userSocket, taskSocket]) {
          const frames = socket.sentMessages
            .map(parseUserSignalJson)
            .filter(
              (frame) => frame?.type === "TaskEntityChanged" && frame.taskId === fixture.taskId,
            );
          expect(frames).toHaveLength(1);
          expect(frames[0]).toMatchObject({
            fromVersion: resident === "warm" ? before?.entity.version : null,
            toVersion: committed?.cardChangeSeq,
            entity: { phase: "closed", outcome: "success" },
            actions: ["task.actions"],
          });
          const frame = frames[0];
          if (frame?.type !== "TaskEntityChanged") throw new Error("Missing task entity frame");
          expect(frame.lazySlices).toContain("results");
          if (runtime) {
            // Status patches do not invalidate agent identity or usage slices.
            expect(frame.lazySlices).not.toContain("agents");
            expect(frame.lazySlices).not.toContain("usage");
          }
          if (!runtime) {
            // Resetting the checkout invalidates the agent slice in the close frame.
            expect(frame.lazySlices).toContain("agents");
            expect(frame.agentPatch).toBeUndefined();
          } else if (resident === "warm") {
            // The resident holds agent parts and close leaves agent rows unchanged.
            expect(before?.agentPart).toBeDefined();
            expect(frame.agentPatch).toBeUndefined();
          } else {
            // A filled pre-image carries no agent parts, so the patch replaces them.
            expect(frame.agentPatch?.agents).toMatchObject([
              { id: fixture.coordinator.id, state: "idle" },
            ]);
            expect(frame.agentPatch?.usage).toMatchObject([
              { agentId: fixture.coordinator.id, main: null, subagent: null, context: null },
            ]);
          }
          expect(frame.lazySlices.includes("todos")).toBe(pendingQuestion);
        }
        expect(userSocket.sentMessages.map(parseUserSignalJson)).toContainEqual(
          expect.objectContaining({ type: "taskCardChanged", taskId: fixture.taskId }),
        );
        expect(getTaskEntityStore().get(fixture.taskId)?.entity).toMatchObject({
          phase: "closed",
          outcome: "success",
          agentWorking: false,
          version: committed?.cardChangeSeq,
        });
      } finally {
        unsubscribeTask();
        unsubscribeUser();
      }
    },
  );

  it("commits the owner write, cursor, and reconnect journal together", async () => {
    const fixture = await scaffoldTask(db);
    const beforeJournal = await db.execute(sql`
      SELECT count(*)::int AS count FROM task_card_changes WHERE project_id = ${fixture.projectId}
    `);
    await commitTaskCardMutation(
      db,
      {
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        writerKind: "task",
        signals: [{ tag: "taskChanged" }],
      },
      async (tx) => {
        await tx.update(tasks).set({ title: "renamed" }).where(eq(tasks.id, fixture.taskId));
      },
    );

    const [task] = await db
      .select({ title: tasks.title, seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId))
      .limit(1);
    const journal = await db.execute(sql`
      SELECT task_id, card_change_seq, kind FROM task_card_changes
      WHERE project_id = ${fixture.projectId}
      ORDER BY card_change_seq
    `);
    expect(task?.title).toBe("renamed");
    expect(task?.seq).toBeTypeOf("number");
    expect(journal.rows).toHaveLength(Number(beforeJournal.rows[0]?.count) + 1);
    expect(journal.rows.at(-1)).toEqual(
      expect.objectContaining({ task_id: fixture.taskId, kind: "upsert" }),
    );
    expect(Number(journal.rows.at(-1)?.card_change_seq)).toBe(task?.seq);
  });

  it("rolls the owner write and journal back when the owner boundary fails", async () => {
    const fixture = await scaffoldTask(db);
    const [before] = await db
      .select({ title: tasks.title, seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId))
      .limit(1);
    const beforeJournal = await db.execute(sql`
      SELECT count(*)::int AS count FROM task_card_changes WHERE project_id = ${fixture.projectId}
    `);
    await expect(
      commitTaskCardMutation(
        db,
        {
          taskId: fixture.taskId,
          projectId: fixture.projectId,
          writerKind: "task",
          signals: [{ tag: "taskChanged" }],
        },
        async (tx) => {
          await tx
            .update(tasks)
            .set({ title: "must roll back" })
            .where(eq(tasks.id, fixture.taskId));
          throw new Error("crash before commit");
        },
      ),
    ).rejects.toThrow("crash before commit");

    const [task] = await db
      .select({ title: tasks.title, seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId))
      .limit(1);
    const journal = await db.execute(sql`
      SELECT 1 FROM task_card_changes WHERE project_id = ${fixture.projectId}
    `);
    expect(task).toEqual(before);
    expect(journal.rows).toHaveLength(Number(beforeJournal.rows[0]?.count));
  });

  it("rolls an exact-owner update back with its optional card mutation", async () => {
    const fixture = await scaffoldTask(db);
    const [owner] = await db
      .select({ state: agents.state })
      .from(agents)
      .where(eq(agents.id, fixture.coordinator.id))
      .limit(1);
    const [taskBefore] = await db
      .select({ seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId))
      .limit(1);
    await expect(
      commitOptionalTaskCardMutation(
        db,
        {
          taskId: fixture.taskId,
          projectId: fixture.projectId,
          writerKind: "agent",
          signals: [{ tag: "agentChanged" }],
        },
        async (tx) => {
          await tx
            .update(agents)
            .set({ state: "errored" })
            .where(eq(agents.id, fixture.coordinator.id));
          throw new Error("fail after exact owner update");
        },
      ),
    ).rejects.toThrow("fail after exact owner update");
    const [ownerAfter] = await db
      .select({ state: agents.state })
      .from(agents)
      .where(eq(agents.id, fixture.coordinator.id))
      .limit(1);
    const [taskAfter] = await db
      .select({ seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId))
      .limit(1);
    expect(ownerAfter).toEqual(owner);
    expect(taskAfter).toEqual(taskBefore);
  });

  it("the compatibility publication bridge does not allocate without a committed owner cursor", async () => {
    const fixture = await scaffoldTask(db);
    await commitTaskCardMutation(
      db,
      {
        taskId: fixture.taskId,
        projectId: fixture.projectId,
        writerKind: "task",
        signals: [{ tag: "taskChanged" }],
      },
      () => Promise.resolve(undefined),
    );
    const [before] = await db
      .select({ seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId))
      .limit(1);
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: fixture.taskId,
      projectId: fixture.projectId,
      signals: [{ tag: "taskChanged" }],
    });
    const [after] = await db
      .select({ seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId))
      .limit(1);
    expect(after?.seq).toBe(before?.seq);
  });

  it("publishes one entity frame for a lifecycle event", async () => {
    const fixture = await scaffoldTask(db, { taskStatus: "created" });
    const boundary = productionTaskEntityMutationBoundary(db);
    await boundary.settleFill(
      db.transaction((tx) => boundary.fillInTransaction(tx, fixture.taskId)),
      fixture.taskId,
    );
    const socket = new MockWebSocket();
    registerUserSubscriber(
      {
        membershipId: fixture.membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      },
      asWs(socket),
    );

    const [state] = await db
      .select({ head: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId))
      .limit(1);
    if (state === undefined) throw new Error("missing lifecycle head");
    const settlement = await boundary.settleForPublication(
      db.transaction((tx) =>
        boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
          await appendAndProjectTaskLifecycle(ownerTx, {
            taskId: fixture.taskId,
            dedupeKey: `test:entity-frame:${fixture.taskId}`,
            previousLifecycleEventId: state.head,
            source: "system",
            payload: { type: "TaskPlanningStarted", cycle: 1 },
          });
          return { value: undefined, sources: ["reducer"] };
        }),
      ),
      [fixture.taskId],
    );

    await publishCommittedTaskMutation(db, {
      taskId: fixture.taskId,
      projectId: fixture.projectId,
      signals: [{ tag: "taskStateChanged" }],
      settlement,
    });

    const signals = socket.sentMessages.map(parseUserSignalJson);
    expect(signals.map((signal) => signal?.type)).toEqual(["TaskEntityChanged", "taskCardChanged"]);
    const entityFrame = signals[0];
    expect(entityFrame).toMatchObject({
      type: "TaskEntityChanged",
      taskId: fixture.taskId,
      entity: { phase: "plan" },
    });
    const card = signals[1];
    expect(card?.type).toBe("taskCardChanged");
  });

  it("publishes an artifact-state task update as its card only, without list or queue signals", async () => {
    const fixture = await scaffoldTask(db, { taskStatus: "created" });
    const boundary = productionTaskEntityMutationBoundary(db);
    await boundary.settleFill(
      db.transaction((tx) => boundary.fillInTransaction(tx, fixture.taskId)),
      fixture.taskId,
    );
    const socket = new MockWebSocket();
    registerUserSubscriber(
      {
        membershipId: fixture.membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      },
      asWs(socket),
    );
    const result = emptyWebhookCoreResult();
    result.publications.taskIds.push(fixture.taskId);

    await publishProjectWebhookResult(db, result);

    const types = socket.sentMessages.map((message) => parseUserSignalJson(message)?.type);
    expect(types).toContain("taskCardChanged");
    expect(types).not.toContain("taskListChanged");
    expect(types).not.toContain("queueChanged");
  });

  it("derives the card from the settled snapshot, equal to the card read, and falls back on a partial one", async () => {
    const fixture = await scaffoldTask(db, { taskStatus: "created" });
    const boundary = productionTaskEntityMutationBoundary(db);
    const readCard = async () => {
      const read = await resolveTaskCard(db, fixture.taskId);
      return read === null ? null : taskCardWireFromProjection(read);
    };
    // What a tail's capture settles: a fresh fill under the task lock.
    const settledEntity = async () => {
      const filled = await db.transaction((tx) => boundary.fillInTransaction(tx, fixture.taskId));
      if (filled === null) throw new Error("no settled snapshot");
      return filled.entity;
    };
    await boundary.settleFill(
      db.transaction((tx) => boundary.fillInTransaction(tx, fixture.taskId)),
      fixture.taskId,
    );
    expect(await committedTaskCard(db, fixture.taskId, await settledEntity())).toEqual(
      await readCard(),
    );

    // A lifecycle transition, captured post-commit by the compatibility path.
    const [state] = await db
      .select({ head: taskStates.lastLifecycleEventId })
      .from(taskStates)
      .where(eq(taskStates.taskId, fixture.taskId))
      .limit(1);
    if (state === undefined) throw new Error("missing lifecycle head");
    await boundary.settle(
      db.transaction((tx) =>
        boundary.mutateInTransaction(tx, fixture.taskId, async (ownerTx) => {
          await appendAndProjectTaskLifecycle(ownerTx, {
            taskId: fixture.taskId,
            dedupeKey: `test:card-equivalence:${fixture.taskId}`,
            previousLifecycleEventId: state.head,
            source: "system",
            payload: { type: "TaskPlanningStarted", cycle: 1 },
          });
          return { value: undefined, sources: ["reducer"] };
        }),
      ),
      [fixture.taskId],
    );
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: fixture.taskId,
      signals: [{ tag: "taskStateChanged" }],
    });
    const transitioned = await readCard();
    expect(transitioned).toMatchObject({ phase: "plan" });
    expect(await committedTaskCard(db, fixture.taskId, await settledEntity())).toEqual(
      transitioned,
    );

    // A snapshot missing a card field is never published as is.
    const { title: _title, ...partial } = await settledEntity();
    void _title;
    expect(
      await committedTaskCard(
        db,
        fixture.taskId,
        partial as Awaited<ReturnType<typeof settledEntity>>,
      ),
    ).toEqual(transitioned);
  });

  it("does not allocate or publish an entity frame for an already-working signal", async () => {
    const fixture = await scaffoldTask(db, { coordinatorState: "working" });
    const boundary = productionTaskEntityMutationBoundary(db);
    await boundary.settleFill(
      db.transaction((tx) => boundary.fillInTransaction(tx, fixture.taskId)),
      fixture.taskId,
    );
    const socket = new MockWebSocket();
    registerUserSubscriber(
      {
        membershipId: fixture.membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      },
      asWs(socket),
    );
    const [before] = await db
      .select({ seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId))
      .limit(1);

    await db.update(agents).set({ state: "working" }).where(eq(agents.id, fixture.coordinator.id));
    await publishCommittedTaskMutationWithoutPreImage(db, {
      taskId: fixture.taskId,
      signals: [{ tag: "agentChanged" }, { tag: "taskChanged" }],
    });

    const [after] = await db
      .select({ seq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, fixture.taskId))
      .limit(1);
    expect(after?.seq).toBe(before?.seq);
    expect(socket.sentMessages.map(parseUserSignalJson)).not.toContainEqual(
      expect.objectContaining({ type: "TaskEntityChanged" }),
    );
  });
});

describe("trailing telemetry publication drain", () => {
  async function setup() {
    const { pglite } = await createTestDatabase();
    const { db, queries } = observeTestDatabase(pglite);
    const fixture = await scaffoldTask(db);
    const socket = new MockWebSocket();
    resetUiHubForTests();
    registerUiTaskSubscriber(fixture.taskId, asWs(socket), "verbose", {
      membershipId: fixture.membershipId,
      accountId: fixture.accountId,
      userId: fixture.userId,
      projectId: fixture.projectId,
    });
    const context = async (tokensUsed: number) => {
      const row = await insertTaskEventRow(db, {
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        eventType: "ContextLength",
        source: "runtime",
        publication: "caller",
        payload: {
          type: "ContextLength",
          agentId: String(fixture.coordinator.id),
          tokensUsed,
          tokensMax: 200_000,
          compactions: 0,
        },
      });
      if (!row) throw new Error("context event missing");
      return row;
    };
    const notice = async () => {
      const row = await insertTaskEventRow(db, {
        taskId: fixture.taskId,
        agentId: null,
        source: "system",
        eventType: "SystemInput",
        publication: "caller",
        payload: { type: "SystemInput", kind: "review_notice", text: "durable notice" },
      });
      if (!row) throw new Error("notice event missing");
      return row;
    };
    return {
      db,
      queries,
      fixture,
      socket,
      context,
      notice,
      async close() {
        await drainTaskTelemetryPublications();
        resetUiHubForTests();
        await destroyTestDatabase(pglite);
      },
    };
  }

  it("retains raw anchors in order and allocates one usage cursor without touching updatedAt", async () => {
    const r = await setup();
    try {
      const rows = [await r.context(1), await r.context(2), await r.context(3)];
      const [before] = await r.db
        .select({ updatedAt: tasks.updatedAt })
        .from(tasks)
        .where(eq(tasks.id, r.fixture.taskId));
      r.queries.length = 0;
      for (const row of rows) await publishInsertedTaskEvent(r.db, row);
      expect(r.socket.sentMessages).toHaveLength(0);
      await drainTaskTelemetryPublications();
      expect(
        r.socket.sentMessages.flatMap((text) => {
          const { id } = JSON.parse(text) as { id?: string };
          return id ? [id] : [];
        }),
      ).toEqual(rows.map((row) => row.id));
      expect(
        r.queries.filter((q) => /insert\s+into\s+"?task_card_changes"?/i.test(q.sql)),
      ).toHaveLength(1);
      const [after] = await r.db
        .select({ updatedAt: tasks.updatedAt })
        .from(tasks)
        .where(eq(tasks.id, r.fixture.taskId));
      expect(after?.updatedAt).toEqual(before?.updatedAt);
    } finally {
      await r.close();
    }
  });

  it("flushes before the common direct raw-event boundary used by quiescence nudges", async () => {
    const r = await setup();
    try {
      const context = await r.context(1);
      const notice = await r.notice();
      await publishInsertedTaskEvent(r.db, context);
      await publishUiTaskEvent(r.db, notice);
      expect(
        r.socket.sentMessages.flatMap((text) => {
          const { id } = JSON.parse(text) as { id?: string };
          return id ? [id] : [];
        }),
      ).toEqual([context.id, notice.id]);
    } finally {
      await r.close();
    }
  });

  it("flushes pending anchors before EmittedSystemInputs opens its authority transaction", async () => {
    const r = await setup();
    try {
      const { runtimeId } = await createTestRuntime(r.db, {
        accountId: r.fixture.accountId,
      });
      await r.db
        .update(runtimes)
        .set({ activeConnectionId: "publication", activeConnectionSeq: 1 })
        .where(eq(runtimes.id, runtimeId));
      const context = await r.context(1);
      const notice = await r.notice();
      await publishInsertedTaskEvent(r.db, context);
      const emitted = new EmittedSystemInputs();
      emitted.add(notice);
      await emitted.publish(r.db, sessionAuthority(runtimeId, "publication", 1));
      expect(
        r.socket.sentMessages.flatMap((text) => {
          const { id } = JSON.parse(text) as { id?: string };
          return id ? [id] : [];
        }),
      ).toEqual([context.id, notice.id]);
    } finally {
      await r.close();
    }
  });

  it("drains only anchors below the waiting event id when a newer anchor is already queued", async () => {
    const r = await setup();
    try {
      const first = await r.context(1);
      const notice = await r.notice();
      const later = await r.context(2);
      await publishInsertedTaskEvent(r.db, first);
      await publishInsertedTaskEvent(r.db, later);
      await publishUiTaskEvent(r.db, notice);
      await drainTaskTelemetryPublications();
      expect(
        r.socket.sentMessages.flatMap((text) => {
          const { id } = JSON.parse(text) as { id?: string };
          return id ? [id] : [];
        }),
      ).toEqual([first.id, notice.id, later.id]);
    } finally {
      await r.close();
    }
  });

  it.each(["direct raw event", "authority-present system input"] as const)(
    "holds the handoff for %s when newer telemetry commits during blocked fanout",
    async (path) => {
      const r = await setup();
      const entered = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const fanout = membershipAuthority.runAuthorizedUiTaskFanout;
      let held = false;
      const blocked = vi
        .spyOn(membershipAuthority, "runAuthorizedUiTaskFanout")
        .mockImplementation(async (...args) => {
          if (args[1] === r.fixture.taskId && !held) {
            held = true;
            entered.resolve(undefined);
            await release.promise;
          }
          return fanout(...args);
        });
      let publication: Promise<void> | undefined;
      let trailing: Promise<void> | undefined;
      try {
        const { runtimeId } = await createTestRuntime(r.db, {
          accountId: r.fixture.accountId,
        });
        await r.db
          .update(runtimes)
          .set({ activeConnectionId: "publication", activeConnectionSeq: 1 })
          .where(eq(runtimes.id, runtimeId));
        const first = await r.context(1);
        const notice = await r.notice();
        await publishInsertedTaskEvent(r.db, first);
        if (path === "direct raw event") publication = publishUiTaskEvent(r.db, notice);
        else {
          const emitted = new EmittedSystemInputs();
          emitted.add(notice);
          publication = emitted.publish(r.db, sessionAuthority(runtimeId, "publication", 1));
        }
        await entered.promise;
        const later = await r.context(2);
        expect(first.id < notice.id && notice.id < later.id).toBe(true);
        await publishInsertedTaskEvent(r.db, later);
        // A trailing pass requested during the held fanout must queue behind B,
        // including when B still has to open its authority transaction.
        trailing = flushTaskTelemetryPublications(r.fixture.taskId);
        release.resolve(undefined);
        await Promise.all([publication, trailing]);
        await drainTaskTelemetryPublications();
        expect(
          r.socket.sentMessages.flatMap((text) => {
            const { id } = JSON.parse(text) as { id?: string };
            return id ? [id] : [];
          }),
        ).toEqual([first.id, notice.id, later.id]);
      } finally {
        release.resolve(undefined);
        await Promise.allSettled([publication, trailing]);
        blocked.mockRestore();
        await r.close();
      }
    },
  );

  describe("telemetry publication failure recovery", () => {
    it("retries marker creation before any broadcast and retains ordered anchors", async () => {
      const r = await setup();
      const previous = browserPublications();
      installBrowserPublications({ ...previous, enabled: true });
      const prepare = vi
        .spyOn(publicationBatch, "preparePublicationBatch")
        .mockRejectedValueOnce(new Error("marker database unavailable"));
      try {
        const rows = [await r.context(1), await r.context(2)];
        for (const row of rows) await publishInsertedTaskEvent(r.db, row);
        await drainTaskTelemetryPublications();
        expect(prepare).toHaveBeenCalledTimes(3);
        expect(eventIds(r.socket)).toEqual(rows.map((row) => row.id));
        expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
      } finally {
        prepare.mockRestore();
        installBrowserPublications(previous);
        await r.close();
      }
    });

    it("retries a local membership failure before advancing any anchor", async () => {
      const r = await setup();
      const fanout = vi
        .spyOn(membershipAuthority, "runAuthorizedUiTaskFanout")
        .mockRejectedValueOnce(new Error("membership database unavailable"));
      try {
        const rows = [await r.context(1), await r.context(2)];
        for (const row of rows) await publishInsertedTaskEvent(r.db, row);
        await drainTaskTelemetryPublications();
        expect(fanout).toHaveBeenCalledTimes(4);
        expect(eventIds(r.socket)).toEqual(rows.map((row) => row.id));
      } finally {
        fanout.mockRestore();
        await r.close();
      }
    });

    it.each(["marker creation", "local membership"] as const)(
      "persistent %s failure reconnects local task viewers and retains unsent anchors for a later drain",
      async (failure) => {
        const r = await setup();
        const previous = browserPublications();
        const prepare = vi.spyOn(publicationBatch, "preparePublicationBatch");
        const fanout = vi.spyOn(membershipAuthority, "runAuthorizedUiTaskFanout");
        const unrelated = new MockWebSocket();
        registerUiTaskSubscriber("unrelated-task", asWs(unrelated), "verbose", {
          membershipId: r.fixture.membershipId,
          accountId: r.fixture.accountId,
          userId: r.fixture.userId,
          projectId: r.fixture.projectId,
        });
        if (failure === "marker creation") {
          installBrowserPublications({ ...previous, enabled: true });
          prepare.mockRejectedValue(new Error("persistent marker failure"));
        } else fanout.mockRejectedValue(new Error("persistent membership failure"));
        try {
          const row = await r.context(1);
          await publishInsertedTaskEvent(r.db, row);
          await expect(drainTaskTelemetryPublications()).rejects.toThrow("persistent");
          expect(failure === "marker creation" ? prepare : fanout).toHaveBeenCalledTimes(3);
          expect(r.socket.closes).toEqual([1012]);
          expect(unrelated.closes).toEqual([]);
          expect(r.socket.sentMessages).toEqual([]);
          prepare.mockRestore();
          fanout.mockRestore();
          installBrowserPublications(previous);
          r.socket.readyState = 1;
          await drainTaskTelemetryPublications();
          expect(eventIds(r.socket)).toEqual([row.id]);
        } finally {
          prepare.mockRestore();
          fanout.mockRestore();
          installBrowserPublications(previous);
          await r.close();
        }
      },
    );

    it("requests task reconnect and leaves a sticky recovery marker after partial delivery", async () => {
      const r = await setup();
      const previous = browserPublications();
      installBrowserPublications({ ...previous, enabled: true });
      const original = membershipAuthority.runAuthorizedUiTaskFanout;
      let calls = 0;
      const fanout = vi
        .spyOn(membershipAuthority, "runAuthorizedUiTaskFanout")
        .mockImplementation((...args) => {
          calls += 1;
          if (calls === 2) return Promise.reject(new Error("second anchor fanout failed"));
          return original(...args);
        });
      try {
        const rows = [await r.context(1), await r.context(2)];
        for (const row of rows) await publishInsertedTaskEvent(r.db, row);
        await drainTaskTelemetryPublications();
        expect(fanout).toHaveBeenCalledTimes(4);
        expect(r.socket.closes).toEqual([1012]);
        expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
      } finally {
        fanout.mockRestore();
        installBrowserPublications(previous);
        await r.close();
      }
    });
  });

  it.each([60, 300])(
    "does not let a detached trailing timer overtake held durable fanout at %sms",
    async (elapsed) => {
      const r = await setup();
      const enteredA = Promise.withResolvers<undefined>();
      const releaseA = Promise.withResolvers<undefined>();
      const enteredB = Promise.withResolvers<undefined>();
      const releaseB = Promise.withResolvers<undefined>();
      const original = membershipAuthority.runAuthorizedUiTaskFanout;
      let calls = 0;
      const fanout = vi
        .spyOn(membershipAuthority, "runAuthorizedUiTaskFanout")
        .mockImplementation(async (...args) => {
          calls += 1;
          if (calls === 1) {
            enteredA.resolve(undefined);
            await releaseA.promise;
          }
          if (calls === 3) {
            enteredB.resolve(undefined);
            await releaseB.promise;
          }
          return original(...args);
        });
      let publication: Promise<void> | undefined;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const first = await r.context(1);
        const notice = await r.notice();
        await publishInsertedTaskEvent(r.db, first);
        publication = publishUiTaskEvent(r.db, notice);
        await enteredA.promise;
        const later = await r.context(2);
        await publishInsertedTaskEvent(r.db, later);
        releaseA.resolve(undefined);
        await enteredB.promise;
        await vi.advanceTimersByTimeAsync(elapsed);
        expect(eventIds(r.socket)).toEqual([first.id]);
        releaseB.resolve(undefined);
        await publication;
        await drainTaskTelemetryPublications();
        expect(eventIds(r.socket)).toEqual([first.id, notice.id, later.id]);
      } finally {
        releaseA.resolve(undefined);
        releaseB.resolve(undefined);
        await Promise.allSettled([publication]);
        vi.useRealTimers();
        fanout.mockRestore();
        await r.close();
      }
    },
  );

  it("coalesces task usage and drains deterministically without timer sleeps", async () => {
    const raw = [] as string[];
    let usages = 0;
    const db = {} as TestDb;
    const base = {
      id: "a",
      taskId: "timer-task",
    } as typeof import("@/server/db/schema").events.$inferSelect;
    enqueueTaskTelemetryPublication(
      db,
      base,
      (_db, row) => {
        raw.push(row.id);
        return Promise.resolve();
      },
      () => {
        usages++;
        return Promise.resolve();
      },
    );
    enqueueTaskTelemetryPublication(
      db,
      { ...base, id: "b" },
      () => Promise.resolve(),
      () => Promise.resolve(),
    );
    await drainTaskTelemetryPublications();
    expect(raw).toEqual(["a", "b"]);
    expect(usages).toBe(1);
  });
  it("caps the trailing delay at 250ms under a continuous burst", async () => {
    vi.useFakeTimers();
    const raw: string[] = [];
    let usages = 0;
    const db = {} as TestDb;
    const row = {
      id: "0",
      taskId: "timer-cap-task",
    } as typeof import("@/server/db/schema").events.$inferSelect;
    const publish = (_db: AppDb, event: typeof row) => {
      raw.push(event.id);
      return Promise.resolve();
    };
    const usage = () => {
      usages++;
      return Promise.resolve();
    };
    try {
      for (let i = 0; i < 6; i++) {
        enqueueTaskTelemetryPublication(db, { ...row, id: String(i) }, publish, usage);
        await vi.advanceTimersByTimeAsync(40);
      }
      enqueueTaskTelemetryPublication(db, { ...row, id: "6" }, publish, usage);
      await vi.advanceTimersByTimeAsync(9);
      expect(raw).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(raw).toEqual(["0", "1", "2", "3", "4", "5", "6"]);
      expect(usages).toBe(1);
    } finally {
      await drainTaskTelemetryPublications();
      vi.useRealTimers();
    }
  });
});
