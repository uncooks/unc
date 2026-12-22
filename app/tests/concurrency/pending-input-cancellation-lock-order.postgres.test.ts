import * as runtimeConnection from "@/server/runtime/connection";
import * as runtimeCommands from "@/server/runtime/commands";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { currentRuntimeConnectionMock } from "../helpers/runtime-connection-mocks";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import { insertCreatedDraft } from "../helpers/dev-task";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { ulid } from "ulid";
import {
  agents,
  artifacts,
  events,
  pendingAgentInputs,
  pendingInputCancellations,
  tasks,
} from "@/server/db/schema";
import {
  claimPendingInputDispatchRow,
  deliverOrQueueToAgent,
  dispatchPendingInputsForAgent,
} from "@/server/engine/delivery";
import { draftNoticeNotificationId, draftNoticeRefId } from "@/server/engine/draft-notice";
import { insertPendingAgentInput } from "@/server/engine/pending-input-insert";
import { terminallyRemovePendingInput } from "@/server/engine/pending-input-outbox";
import { seedIdleDreamTask } from "../helpers/idle-dream-wake";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });
const runtimeCommand = checkedSpyOn(runtimeCommands, "sendRuntimeCommand");

describePostgres("pending input cancellation lock order", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let sender: PostgresSession;
  let remover: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "pending-cancellation-locks",
      schema: { kind: "app" },
    });
    seed = await env.session("cancellation fixture");
    sender = await env.session("input sender");
    remover = await env.session("input removal");
  }, 180_000);
  beforeEach(() => {
    const runtimeFixture = currentRuntimeConnectionMock(runtimeConnection);
    vi.mocked(runtimeConnection.isRuntimeConnected).mockReturnValue(true);
    vi.mocked(runtimeConnection.runtimeHasCapability).mockReturnValue(false);
    vi.mocked(runtimeConnection.authorityForRuntime).mockImplementation(
      runtimeFixture.authorityForRuntime,
    );
    runtimeCommand.mockReset().mockImplementation(acceptRuntimeCommand);
  });
  afterAll(async () => {
    await env.destroy();
  });

  it.each([
    { kind: "question_answered" as const, reason: "consumed" as const },
    { kind: "review_notice" as const, reason: "dropped" as const },
  ])(
    "a $kind removal holding the input row does not wait for sender-owned task or agent locks",
    async ({ kind, reason }) => {
      for (const claimed of [false, true]) {
        const s = await seedIdleDreamTask(seed.db);
        if (reason === "dropped") await updateTaskPolicy(seed.db, s.taskId, { kind: "goal" });
        const id = ulid();
        const deliveryAttemptId = crypto.randomUUID();
        const incarnation = (
          await seed.db.select().from(agents).where(eq(agents.id, s.coordinator.id))
        )[0]?.turnIncarnationId;
        if (!incarnation) throw new Error("missing incarnation");
        await seed.db.insert(pendingAgentInputs).values({
          id,
          taskId: s.taskId,
          targetAgentId: s.coordinator.id,
          payload: "held answer or finding notice",
          kind,
          ...(claimed
            ? {
                dispatchClaimedAt: new Date(),
                deliveryAttemptId,
                sentSpawnIncarnationId: incarnation,
              }
            : {}),
        });
        const rowHeld = barrier();
        const deleteNow = barrier();
        const prefixHeld = barrier();
        const deleteInput = remover.db.transaction(async (tx) => {
          await tx
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, id))
            .for("update");
          rowHeld.release();
          await deleteNow.wait;
          return terminallyRemovePendingInput(tx, {
            identity: claimed
              ? { id, deliveryAttemptId, sentSpawnIncarnationId: incarnation }
              : { id, deliveryAttemptId: null, sentSpawnIncarnationId: null },
            reason,
          });
        });
        await rowHeld.wait;
        const claim = sender.db.transaction(async (tx) => {
          await tx.select().from(tasks).where(eq(tasks.id, s.taskId)).for("update");
          await tx.select().from(agents).where(eq(agents.id, s.coordinator.id)).for("update");
          prefixHeld.release();
          await tx
            .select()
            .from(pendingAgentInputs)
            .where(eq(pendingAgentInputs.id, id))
            .for("update");
          return claimPendingInputDispatchRow(tx, {
            id,
            deliveryAttemptId: crypto.randomUUID(),
            executionGeneration: 0,
            spawnIncarnationId: incarnation,
          });
        });
        await prefixHeld.wait;
        try {
          expect(await env.waitUntilBlocked(sender)).toContain(remover.pid);
        } finally {
          deleteNow.release();
        }
        expect(await deleteInput).toMatchObject({ removed: true });
        expect(await claim).toBeNull();
        const cancellations = await seed.db
          .select()
          .from(pendingInputCancellations)
          .where(eq(pendingInputCancellations.agentId, s.coordinator.id));
        expect(cancellations).toHaveLength(claimed ? 1 : 0);
      }
    },
  );

  it("terminal deletion waits until SendInput crosses the final socket fence", async () => {
    const s = await seedIdleDreamTask(seed.db);
    const beforeWrite = barrier();
    const writeNow = barrier();
    const send = deliverOrQueueToAgent(sender.db, {
      taskId: s.taskId,
      targetAgentId: s.coordinator.id,
      payload: "ordered input",
      kind: "review_notice",
      interruptAfterInput: false,
      dispatchFence: async (dispatch) => {
        beforeWrite.release();
        await writeNow.wait;
        dispatch();
      },
    });
    await beforeWrite.wait;
    const [row] = await seed.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.targetAgentId, s.coordinator.id));
    if (!row?.deliveryAttemptId || !row.sentSpawnIncarnationId)
      throw new Error("missing committed claim");
    const remove = terminallyRemovePendingInput(remover.db, {
      identity: {
        id: row.id,
        deliveryAttemptId: row.deliveryAttemptId,
        sentSpawnIncarnationId: row.sentSpawnIncarnationId,
      },
      reason: "consumed",
    });
    try {
      expect(await env.waitUntilBlocked(remover)).toContain(sender.pid);
      expect(
        await seed.db
          .select()
          .from(pendingInputCancellations)
          .where(eq(pendingInputCancellations.deliveryAttemptId, row.deliveryAttemptId)),
      ).toEqual([]);
    } finally {
      writeNow.release();
    }
    expect(await send).toMatchObject({ outcome: "sent" });
    expect(await remove).toMatchObject({ removed: true });
    expect(
      await seed.db
        .select()
        .from(pendingInputCancellations)
        .where(eq(pendingInputCancellations.deliveryAttemptId, row.deliveryAttemptId)),
    ).toHaveLength(1);
  });
  it("a collab draft's triage notice holds the draft through the send, so its start orders with it", async () => {
    const goal = await seedIdleDreamTask(seed.db);
    await updateTaskPolicy(seed.db, goal.taskId, { kind: "goal" });
    const creator = await scaffoldTask(seed.db, {
      accountId: goal.accountId,
      userId: goal.userId,
      withWorker: false,
      taskNumber: 61,
    });
    await updateTaskPolicy(seed.db, creator.taskId, {
      projectId: goal.projectId,
      workflowId: goal.workflowId,
    });
    await seed.db
      .update(tasks)
      .set({ parentTaskId: goal.taskId, goalTaskId: goal.taskId })
      .where(eq(tasks.id, creator.taskId));
    const draftOf = (number: number) =>
      insertCreatedDraft(seed.db, {
        projectId: goal.projectId,
        creatorTaskId: creator.taskId,
        userId: goal.userId,
        number,
        kind: "collab",
      });
    let writes = 0;
    const beforeWrite = barrier();
    const writeNow = barrier();
    const notify = (draft: string, fenced: boolean) =>
      deliverOrQueueToAgent(sender.db, {
        taskId: goal.taskId,
        targetAgentId: goal.coordinator.id,
        payload: `triage ${draft}`,
        kind: "goal_relation_notice",
        interruptAfterInput: false,
        refId: draftNoticeRefId(draft),
        notificationId: draftNoticeNotificationId(draft, goal.taskId),
        dispatchFence: async (dispatch) => {
          writes++;
          if (fenced) {
            beforeWrite.release();
            await writeNow.wait;
          }
          dispatch();
        },
      });
    const start = async (draft: string) => {
      await remover.query("BEGIN");
      await remover.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [draft]);
      await remover.query("UPDATE task_states SET phase='plan' WHERE task_id=$1", [draft]);
    };

    // The send holds the draft: a start queues behind the socket write.
    const sent = await draftOf(62);
    const sending = notify(sent, true);
    await beforeWrite.wait;
    const starting = start(sent);
    try {
      expect(await env.waitUntilBlocked(remover, { operation: starting })).toContain(sender.pid);
    } finally {
      writeNow.release();
    }
    expect(await sending).toMatchObject({ outcome: "sent" });
    await starting;
    await remover.query("COMMIT");
    expect(writes).toBe(1);

    // A start holding the draft first commits before the final currency read.
    const started = await draftOf(63);
    await start(started);
    const dropping = notify(started, false);
    const settled = Promise.allSettled([dropping]);
    try {
      expect(await env.waitUntilBlocked(sender, { operation: dropping })).toContain(remover.pid);
      await remover.query("COMMIT");
      expect(await dropping).not.toMatchObject({ outcome: "sent" });
    } finally {
      await remover.query("ROLLBACK").catch(() => undefined);
      await settled;
    }
    expect(writes).toBe(1);
  });

  it.each([false, true])(
    "stale conflict removal rechecks a committed source push (returns to conflict head=%s)",
    async (returnsToHead) => {
      const s = await seedIdleDreamTask(seed.db);
      const head = "a".repeat(40),
        sourceId = ulid(),
        inputId = ulid();
      const createdAt = new Date(Date.now() - 60000);
      await seed.db.insert(events).values({
        id: sourceId,
        taskId: s.taskId,
        agentId: null,
        eventType: "WebhookMergeConflict",
        source: "system",
        createdAt,
        payload: {
          type: "WebhookMergeConflict",
          prNumber: 1,
          targetBranch: "main",
          headSha: head,
        },
      });
      await seed.db.insert(artifacts).values([
        {
          seq: 1,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "pr",
          title: "PR",
          prNumber: 1,
          refData: { headBranch: "feature", headSha: head },
        },
        {
          seq: 2,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "branch-pushed",
          title: "push",
          createdAt: new Date(createdAt.getTime() + 1000),
          refData: { branch: "feature", sha: "b".repeat(40) },
        },
      ]);
      await seed.db.transaction((tx) =>
        insertPendingAgentInput(
          tx,
          {
            kind: "review_notice",
            id: inputId,
            taskId: s.taskId,
            targetAgentId: s.coordinator.id,
            payload: "Repair conflict",
            notificationId: `merge-conflict:${sourceId}`,
          },
          { emit: { kind: "review_notice" } },
        ),
      );
      const held = barrier(),
        release = barrier();
      const pushing = sender.db.transaction(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, s.taskId)).for("no key update");
        await tx.insert(artifacts).values({
          seq: 3,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "branch-pushed",
          title: "publication",
          createdAt: new Date(createdAt.getTime() + 2000),
          refData: { branch: "feature", sha: returnsToHead ? head : "c".repeat(40) },
        });
        held.release();
        await release.wait;
      });
      await held.wait;
      const draining = dispatchPendingInputsForAgent(remover.db, s.coordinator.id);
      try {
        expect(await env.waitUntilBlocked(remover)).toContain(sender.pid);
        expect(
          await seed.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId)),
        ).toHaveLength(1);
      } finally {
        release.release();
        await Promise.allSettled([pushing, draining]);
      }
      await pushing;
      await draining;
      expect(
        await seed.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, inputId)),
      ).toHaveLength(returnsToHead ? 1 : 0);
      const suppressed = await seed.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, s.taskId), eq(events.eventType, "SystemInputSuppressed")));
      expect(suppressed).toHaveLength(returnsToHead ? 0 : 1);
      if (!returnsToHead)
        expect(suppressed[0]?.payload).toMatchObject({
          pendingInputId: inputId,
          status: "not_delivered",
        });
    },
  );
});
