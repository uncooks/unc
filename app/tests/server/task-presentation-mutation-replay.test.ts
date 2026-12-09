import { and, eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  taskEffectOrigins,
  taskEffects,
  tasks,
  userNotifications,
} from "@/server/db/schema";
import { registerUserSubscriber, resetUserHubForTests } from "@/server/ui/user-hub";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import { registerUiTaskSubscriber, resetUiHubForTests } from "@/server/ui/hub";
import { TaskStateReplayConflictError } from "@/server/task-state/errors";
import { armOriginKeyEffects, stableTaskEffectOriginKey } from "@/server/task-state/effects/arm";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import {
  mutateTaskPresentation,
  mutateTaskPresentationInTransaction,
} from "@/server/task-state/presentation-mutation";
import { serializeProjectionMutationInput } from "@/server/task-state/transition-input";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];

  send(data: string): void {
    this.sentMessages.push(data);
  }

  close(): void {
    this.readyState = 3;
  }
}

interface EntityFrame {
  type?: string;
  fromVersion?: number | null;
  toVersion?: number;
  lazySlices?: string[];
}

describe("task presentation mutation replay", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
  });

  afterAll(async () => {
    resetUiHubForTests();
    resetUserHubForTests();
    await destroyTestDatabase(pglite);
  });

  async function observeFrames(scaffold: ScaffoldResult) {
    const boundary = productionTaskEntityMutationBoundary(db);
    const baseline = await boundary.settleFill(
      db.transaction((tx) => boundary.fillInTransaction(tx, scaffold.taskId)),
      scaffold.taskId,
    );
    const socket = new MockWebSocket();
    // eslint-disable-next-line @typescript-eslint/no-restricted-types
    registerUiTaskSubscriber(scaffold.taskId, socket as unknown as WebSocket, "verbose", {
      membershipId: scaffold.membershipId,
      accountId: scaffold.accountId,
      userId: scaffold.userId,
      projectId: scaffold.projectId,
    });
    return {
      baselineVersion: baseline?.entity.version,
      frames: () =>
        socket.sentMessages
          .map((message) => JSON.parse(message) as EntityFrame)
          .filter((message) => message.type === "TaskEntityChanged"),
      cursor: async () =>
        (
          await db
            .select({ cardChangeSeq: tasks.cardChangeSeq })
            .from(tasks)
            .where(eq(tasks.id, scaffold.taskId))
        )[0]?.cardChangeSeq,
    };
  }

  function agentMutation(agentId: number, message: string) {
    return serializeProjectionMutationInput({
      ownerMutations: [
        {
          ownerKind: "agent",
          ownerId: agentId,
          expected: { lastErrorMessage: null },
          changes: { lastErrorMessage: message },
        },
      ],
      effects: [],
    });
  }

  function todoMutation(scaffold: ScaffoldResult, seq: number) {
    return serializeProjectionMutationInput({
      ownerMutations: [
        {
          ownerKind: "todo_create",
          ownerId: crypto.randomUUID(),
          values: {
            seq,
            content: `todo ${seq}`,
            createdByAgentId: scaffold.coordinator.id,
            kind: "todo",
            parentTodoId: null,
            targetType: "agent",
            targetAgentId: scaffold.coordinator.id,
            targetUser: null,
          },
        },
      ],
      effects: [],
    });
  }

  function command(scaffold: ScaffoldResult, commandId: string) {
    return {
      taskId: scaffold.taskId,
      commandId,
      kind: "recompute_projections" as const,
      ingress: "effect_callback",
    };
  }

  it("publishes a frame for the owner cursor an in-transaction mutation allocates", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const observed = await observeFrames(scaffold);

    await db.transaction((tx) =>
      mutateTaskPresentationInTransaction(
        tx,
        command(scaffold, "presentation-frame-agent"),
        agentMutation(scaffold.coordinator.id, "recycled"),
      ),
    );

    const frames = observed.frames();
    expect(frames).toHaveLength(1);
    expect(frames[0]?.fromVersion).toBe(observed.baselineVersion);
    expect(frames[0]?.toVersion).toBe(await observed.cursor());
    expect(frames[0]?.lazySlices).toContain("agents");
  });

  it("unions every same-task mutation's sources into one frame per commit", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const observed = await observeFrames(scaffold);

    await db.transaction(async (tx) => {
      await mutateTaskPresentationInTransaction(
        tx,
        command(scaffold, "presentation-union-agent"),
        agentMutation(scaffold.coordinator.id, "first"),
      );
      await mutateTaskPresentationInTransaction(
        tx,
        command(scaffold, "presentation-union-todo"),
        todoMutation(scaffold, 1),
      );
    });

    const frames = observed.frames();
    expect(frames).toHaveLength(1);
    expect(frames[0]?.fromVersion).toBe(observed.baselineVersion);
    expect(frames[0]?.toVersion).toBe(await observed.cursor());
    expect(frames[0]?.lazySlices).toEqual(expect.arrayContaining(["agents", "todos"]));
  });

  it("drops a rolled-back savepoint's sources from the commit's frame", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const observed = await observeFrames(scaffold);

    await db.transaction(async (tx) => {
      await tx
        .transaction(async (savepoint) => {
          await mutateTaskPresentationInTransaction(
            savepoint,
            command(scaffold, "presentation-savepoint-todo"),
            todoMutation(scaffold, 1),
          );
          throw new Error("roll back the todo");
        })
        .catch(() => undefined);
      await mutateTaskPresentationInTransaction(
        tx,
        command(scaffold, "presentation-savepoint-agent"),
        agentMutation(scaffold.coordinator.id, "kept"),
      );
    });

    const frames = observed.frames();
    expect(frames).toHaveLength(1);
    expect(frames[0]?.toVersion).toBe(await observed.cursor());
    expect(frames[0]?.lazySlices).toContain("agents");
    expect(frames[0]?.lazySlices).not.toContain("todos");
  });

  it("publishes the notification snapshot a captured owner mutation raises", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const observed = await observeFrames(scaffold);
    const [coordinator] = await db
      .select({ state: agents.state, retryNotBefore: agents.retryNotBefore })
      .from(agents)
      .where(eq(agents.id, scaffold.coordinator.id));
    const userSocket = new MockWebSocket();
    registerUserSubscriber(
      {
        membershipId: scaffold.membershipId,
        accountId: scaffold.accountId,
        userId: scaffold.userId,
      },
      // eslint-disable-next-line @typescript-eslint/no-restricted-types
      userSocket as unknown as WebSocket,
    );

    await db.transaction((tx) =>
      mutateTaskPresentationInTransaction(
        tx,
        command(scaffold, "presentation-notification-error"),
        serializeProjectionMutationInput({
          ownerMutations: [
            {
              ownerKind: "agent",
              ownerId: scaffold.coordinator.id,
              expected: {
                state: coordinator?.state,
                retryNotBefore: coordinator?.retryNotBefore ?? null,
              },
              changes: { state: "errored", retryNotBefore: null },
            },
          ],
          effects: [],
        }),
      ),
    );

    expect(
      await db
        .select({ id: userNotifications.id })
        .from(userNotifications)
        .where(eq(userNotifications.taskId, scaffold.taskId)),
    ).not.toHaveLength(0);
    expect(observed.frames()).toHaveLength(1);
    expect(
      userSocket.sentMessages
        .map((message) => JSON.parse(message) as { type?: string })
        .filter((message) => message.type === "notificationsChanged"),
    ).toHaveLength(1);
  });

  it("keeps one frame when the caller also captures the task in the same commit", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const observed = await observeFrames(scaffold);
    const boundary = productionTaskEntityMutationBoundary(db);

    await boundary.settle(
      db.transaction((tx) =>
        boundary.mutateInTransaction(tx, scaffold.taskId, async (ownerTx) => {
          await mutateTaskPresentationInTransaction(
            ownerTx,
            command(scaffold, "presentation-captured-agent"),
            agentMutation(scaffold.coordinator.id, "captured"),
          );
          return { value: null, sources: ["agents"] };
        }),
      ),
      [scaffold.taskId],
    );

    const frames = observed.frames();
    expect(frames).toHaveLength(1);
    expect(frames[0]?.fromVersion).toBe(observed.baselineVersion);
    expect(frames[0]?.toVersion).toBe(await observed.cursor());
    expect(
      (await db.select().from(agents).where(eq(agents.id, scaffold.coordinator.id)))[0]
        ?.lastErrorMessage,
    ).toBe("captured");
  });

  it("replays an exact owner mutation before owner CAS or another card version", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const notifiedAt = new Date("2026-09-21T10:00:00.000Z");
    const command = {
      taskId: scaffold.taskId,
      commandId: "presentation-owner-replay",
      kind: "recompute_projections" as const,
      ingress: "scheduler",
    };
    const mutation = serializeProjectionMutationInput({
      ownerMutations: [
        {
          ownerKind: "task",
          ownerId: null,
          expected: { ciGreenNotifiedAt: null },
          changes: { ciGreenNotifiedAt: notifiedAt },
        },
      ],
      effects: [],
    });

    await expect(mutateTaskPresentation(db, command, mutation)).resolves.toMatchObject({
      replayed: false,
    });
    const [afterFirst] = await db
      .select({ cardChangeSeq: tasks.cardChangeSeq, ciGreenNotifiedAt: tasks.ciGreenNotifiedAt })
      .from(tasks)
      .where(eq(tasks.id, scaffold.taskId));
    await expect(mutateTaskPresentation(db, command, mutation)).resolves.toMatchObject({
      replayed: true,
    });
    const [afterReplay] = await db
      .select({ cardChangeSeq: tasks.cardChangeSeq, ciGreenNotifiedAt: tasks.ciGreenNotifiedAt })
      .from(tasks)
      .where(eq(tasks.id, scaffold.taskId));
    expect(afterReplay).toEqual(afterFirst);
    expect(afterReplay?.ciGreenNotifiedAt).toEqual(notifiedAt);
  });

  it("replays an effect-only command without another effect or card version", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const command = {
      taskId: scaffold.taskId,
      commandId: "presentation-effect-replay",
      kind: "recompute_projections" as const,
      ingress: "effect_callback",
    };
    const mutation = serializeProjectionMutationInput({
      ownerMutations: [],
      effects: [
        {
          kind: "db_repair",
          target: "presentation-effect-replay",
          payload: { repairKey: "presentation-effect-replay" },
        },
      ],
    });

    const first = await mutateTaskPresentation(db, command, mutation);
    const [afterFirst] = await db
      .select({ cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, scaffold.taskId));
    await expect(mutateTaskPresentation(db, command, mutation)).resolves.toMatchObject({
      replayed: true,
    });
    const [afterReplay] = await db
      .select({ cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, scaffold.taskId));
    expect(afterReplay).toEqual(afterFirst);
    expect(
      await db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, scaffold.taskId), eq(taskEffects.originKey, first.originKey)),
        ),
    ).toHaveLength(1);
  });

  it("replays the transaction caller before another card version", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const command = {
      taskId: scaffold.taskId,
      commandId: "presentation-transaction-replay",
      kind: "recompute_projections" as const,
      ingress: "effect_callback",
    };
    const mutation = serializeProjectionMutationInput({
      ownerMutations: [
        {
          ownerKind: "task",
          ownerId: null,
          expected: { ciGreenNotifiedAt: null },
          changes: { ciGreenNotifiedAt: new Date("2026-09-21T10:30:00.000Z") },
        },
      ],
      effects: [],
    });

    await expect(
      db.transaction((tx) => mutateTaskPresentationInTransaction(tx, command, mutation)),
    ).resolves.toMatchObject({ replayed: false });
    const [afterFirst] = await db
      .select({ cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, scaffold.taskId));
    await expect(
      db.transaction((tx) => mutateTaskPresentationInTransaction(tx, command, mutation)),
    ).resolves.toMatchObject({ replayed: true });
    const [afterReplay] = await db
      .select({ cardChangeSeq: tasks.cardChangeSeq })
      .from(tasks)
      .where(eq(tasks.id, scaffold.taskId));
    expect(afterReplay).toEqual(afterFirst);
  });

  it("rejects a reused command id with a different owner mutation", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const firstAt = new Date("2026-09-21T11:00:00.000Z");
    const command = {
      taskId: scaffold.taskId,
      commandId: "presentation-owner-conflict",
      kind: "recompute_projections" as const,
      ingress: "scheduler",
    };
    await mutateTaskPresentation(
      db,
      command,
      serializeProjectionMutationInput({
        ownerMutations: [
          {
            ownerKind: "task",
            ownerId: null,
            expected: { ciGreenNotifiedAt: null },
            changes: { ciGreenNotifiedAt: firstAt },
          },
        ],
        effects: [],
      }),
    );

    await expect(
      mutateTaskPresentation(
        db,
        command,
        serializeProjectionMutationInput({
          ownerMutations: [
            {
              ownerKind: "task",
              ownerId: null,
              expected: { ciGreenNotifiedAt: firstAt },
              changes: { ciGreenNotifiedAt: new Date("2026-09-21T11:01:00.000Z") },
            },
          ],
          effects: [],
        }),
      ),
    ).rejects.toBeInstanceOf(TaskStateReplayConflictError);
  });

  it("uses a supplied payload hash as the identity for volatile owner text", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const command = {
      taskId: scaffold.taskId,
      commandId: `review-notification:${scaffold.taskId}:cycle:1`,
      kind: "recompute_projections" as const,
      ingress: "scheduler",
      payloadHash: hashTaskStatePayload({ cycle: 1, effects: [] }),
    };
    const mutation = (now: Date) =>
      serializeProjectionMutationInput({
        ownerMutations: [
          {
            ownerKind: "task",
            ownerId: null,
            expected: { ciGreenNotifiedAt: null },
            changes: { ciGreenNotifiedAt: now },
          },
        ],
        effects: [],
      });

    await expect(
      mutateTaskPresentation(db, command, mutation(new Date("2026-09-21T12:00:00.000Z"))),
    ).resolves.toMatchObject({ replayed: false });
    await expect(
      mutateTaskPresentation(db, command, mutation(new Date("2026-09-21T12:01:00.000Z"))),
    ).resolves.toMatchObject({ replayed: true });
  });

  it("fails closed when a legacy presentation origin has no mutation hash", async () => {
    const scaffold = await scaffoldTask(db, { withWorker: false });
    const commandId = "legacy-presentation-origin";
    await db.transaction((tx) =>
      armOriginKeyEffects(
        tx,
        {
          taskId: scaffold.taskId,
          originKey: stableTaskEffectOriginKey("projection", commandId),
          originCycle: 1,
        },
        [],
      ),
    );
    const [legacy] = await db
      .select({ mutationHash: taskEffectOrigins.mutationHash })
      .from(taskEffectOrigins)
      .where(
        and(
          eq(taskEffectOrigins.taskId, scaffold.taskId),
          eq(taskEffectOrigins.originKey, `projection:${commandId}`),
        ),
      );
    expect(legacy?.mutationHash).toBeNull();

    await expect(
      mutateTaskPresentation(
        db,
        {
          taskId: scaffold.taskId,
          commandId,
          kind: "recompute_projections",
          ingress: "scheduler",
        },
        serializeProjectionMutationInput({ ownerMutations: [], effects: [] }),
      ),
    ).rejects.toBeInstanceOf(TaskStateReplayConflictError);
  });
});
