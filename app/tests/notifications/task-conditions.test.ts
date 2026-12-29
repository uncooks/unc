import { and, eq } from "drizzle-orm";
import { getTaskEntityStore } from "@/server/process-task-entity-store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agents, projects, tasks, taskStates, userNotifications } from "@/server/db/schema";
import { ackNotificationById, subjectHolds } from "@/server/notifications/notifications";
import { applyDormancyPark } from "@/server/task-state/seams/dormancy";
import { resolveTaskState } from "@/server/task-state/resolve";
import { requestResultChangesAs } from "@/server/engine/results/review";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import { childFailedSubjectRef } from "@/lib/notifications";
import { repairTaskNotificationCandidate } from "@/server/notifications/task-condition-reconciliation";
import {
  createTaskEntityMutationBoundary,
  type TaskEntityMutationFrame,
} from "@/server/task-state/entity-mutation";
import { claimDueRows } from "@/server/scheduler/due-work";
import { notificationConditionColumns } from "@/server/scheduler/due-work-columns";

async function claimCandidates(db: TestDb) {
  return (
    await claimDueRows(db, {
      ...notificationConditionColumns,
      limit: 50,
      now: new Date("2030-01-01"),
      extraPredicate: eq(userNotifications.state, "pending"),
    })
  ).map((row) => ({ taskId: row.taskId, cursor: row.id, notificationId: row.id }));
}
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import {
  expectProducedNotification,
  notificationRow,
  raiseTestNotification,
} from "../helpers/notifications";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});
function repair(f: ScaffoldResult, notificationId: string | null = null) {
  return repairTaskNotificationCandidate(db, {
    taskId: f.taskId,
    cursor: `0:${f.taskId}`,
    notificationId,
  });
}
async function marker(taskId: string) {
  return (
    await db.select({ marker: tasks.redNotifiedAt }).from(tasks).where(eq(tasks.id, taskId))
  )[0]?.marker;
}

describe("task condition episodes", () => {
  it.each(["mutation", "capture", "repair"] as const)(
    "%s skips null-marker writes while resolving red, failed-child and review subjects",
    async (caller) => {
      const f = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
      const parent = await scaffoldTask(db, {
        taskStatus: "running",
        withWorker: false,
        userId: f.userId,
        accountId: f.accountId,
      });
      const red = await raiseTestNotification(db, f, {
        category: "taskErrored",
        subjectRef: `red:${f.taskId}`,
      });
      const review = await raiseTestNotification(db, f, {
        category: "taskReview",
        subjectRef: `review:${f.taskId}`,
      });
      const childFailed = await raiseTestNotification(db, parent, {
        category: "goalInput",
        subjectRef: childFailedSubjectRef(f.taskId),
      });
      const independent = await raiseTestNotification(db, parent);
      expect(await marker(f.taskId)).toBeNull();
      const observed = observeTestDatabase(pglite);
      const store = getTaskEntityStore();
      const frames: TaskEntityMutationFrame[] = [];
      const boundary = createTaskEntityMutationBoundary({
        db: observed.db,
        store,
        publish: (frame) => {
          frames.push(frame);
        },
      });
      try {
        if (caller === "repair") {
          await repairTaskNotificationCandidate(observed.db, {
            taskId: f.taskId,
            cursor: `0:${f.taskId}`,
            notificationId: null,
          });
        } else {
          await boundary.settle(
            observed.db.transaction((tx) =>
              caller === "capture"
                ? boundary.captureCommittedBatchInTransaction(tx, [
                    { taskId: f.taskId, sources: [] },
                  ])
                : boundary.mutateInTransaction(tx, f.taskId, async (ownerTx) => {
                    await ownerTx
                      .update(tasks)
                      .set({ title: "Renamed" })
                      .where(eq(tasks.id, f.taskId));
                    return { value: null, sources: ["tasks.title"] };
                  }),
            ),
            [f.taskId],
          );
          expect(store.get(f.taskId)).not.toHaveProperty("redNotifiedAt");
          expect(store.get(f.taskId)?.entity).not.toHaveProperty("redNotifiedAt");
          expect(store.get(f.taskId)?.internal).not.toHaveProperty("redNotifiedAt");
          expect(JSON.stringify(frames)).not.toContain("redNotifiedAt");
          if (caller === "mutation") expect(frames).toHaveLength(1);
        }
        expect(
          observed.queries.filter((query) =>
            query.sql.startsWith('update "tasks" set "red_notified_at"'),
          ),
        ).toHaveLength(0);
        for (const row of [red, review, childFailed])
          expect((await notificationRow(db, row.id)).state).toBe("resolved");
        expect((await notificationRow(db, independent.id)).state).toBe("pending");
        expect(await marker(f.taskId)).toBeNull();
      } finally {
        boundary.evict([f.taskId, parent.taskId]);
      }
    },
  );

  it("repair clears a non-null marker once and skips the next clearing UPDATE", async () => {
    const f = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await db.update(tasks).set({ redNotifiedAt: new Date() }).where(eq(tasks.id, f.taskId));
    const observed = observeTestDatabase(pglite);
    const candidate = { taskId: f.taskId, cursor: `0:${f.taskId}`, notificationId: null };
    await repairTaskNotificationCandidate(observed.db, candidate);
    const writes = () =>
      observed.queries.filter((query) =>
        query.sql.startsWith('update "tasks" set "red_notified_at"'),
      );
    expect(writes()).toHaveLength(1);
    expect(writes()[0]?.params).toContain(null);
    expect(await marker(f.taskId)).toBeNull();
    observed.queries.length = 0;
    await repairTaskNotificationCandidate(observed.db, candidate);
    expect(writes()).toHaveLength(0);
  });

  it.each([
    {
      name: "degraded executing task",
      status: "running",
      archived: false,
      retrying: false,
      red: true,
    },
    {
      name: "retry-parked executing task",
      status: "running",
      archived: false,
      retrying: true,
      red: false,
    },
    {
      name: "closed error without degraded live fields",
      status: "failed",
      archived: false,
      retrying: false,
      red: true,
    },
    {
      name: "archived closed error",
      status: "failed",
      archived: true,
      retrying: false,
      red: false,
    },
    {
      name: "closed success with an errored agent",
      status: "completed",
      archived: false,
      retrying: false,
      red: false,
    },
  ] as const)("red predicate: $name", async ({ status, archived, retrying, red }) => {
    const f = await scaffoldTask(db, { taskStatus: status, withWorker: false });
    await db.delete(userNotifications);
    await db
      .update(tasks)
      .set({ redNotifiedAt: null, errorArchivedAt: archived ? new Date() : null })
      .where(eq(tasks.id, f.taskId));
    await db
      .update(agents)
      .set({ state: "errored", retryNotBefore: retrying ? new Date("2099-01-01") : null })
      .where(eq(agents.id, f.coordinator.id));
    await repair(f);
    if (red) {
      await expectProducedNotification(db, f, "taskErrored", `red:${f.taskId}`);
      expect(await marker(f.taskId)).toBeInstanceOf(Date);
    } else {
      expect(await db.select().from(userNotifications)).toEqual([]);
      expect(await marker(f.taskId)).toBeNull();
    }
  });

  it("archive boundary resolves red and failed-child subjects on different tasks", async () => {
    const child = await scaffoldTask(db, { taskStatus: "failed", withWorker: false });
    const goal = await scaffoldTask(db, {
      taskStatus: "running",
      withWorker: false,
      userId: child.userId,
      accountId: child.accountId,
    });
    const red = (
      await db.select().from(userNotifications).where(eq(userNotifications.taskId, child.taskId))
    )[0];
    if (!red) throw new Error("red fixture card missing");
    const parent = await raiseTestNotification(db, goal, {
      category: "goalInput",
      subjectRef: childFailedSubjectRef(child.taskId),
    });
    const independent = await raiseTestNotification(db, goal);
    const boundary = createTaskEntityMutationBoundary({
      db,
      store: getTaskEntityStore(),
      publish: () => undefined,
    });
    try {
      await boundary.settle(
        db.transaction((tx) =>
          boundary.mutateInTransaction(tx, child.taskId, async (ownerTx) => {
            await ownerTx
              .update(tasks)
              .set({ errorArchivedAt: new Date() })
              .where(eq(tasks.id, child.taskId));
            return { value: null, sources: ["tasks.error_archive"] };
          }),
        ),
        [child.taskId],
      );
      expect((await notificationRow(db, red.id)).state).toBe("resolved");
      expect((await notificationRow(db, parent.id)).state).toBe("resolved");
      expect((await notificationRow(db, independent.id)).state).toBe("pending");
      expect(await marker(child.taskId)).toBeNull();
    } finally {
      boundary.evict([child.taskId]);
    }
  });

  it("keeps a disabled quota park's red claim across writer and repair, and clears it once auto-resume returns", async () => {
    const f = await scaffoldTask(db, { taskStatus: "running", withWorker: false });
    await db.delete(userNotifications);
    await db.update(projects).set({ autoResumeOnQuota: false }).where(eq(projects.id, f.projectId));
    await db
      .update(agents)
      .set({
        state: "errored",
        retryNotBefore: new Date("2099-01-01"),
        retryReason: "quota_exceeded",
      })
      .where(eq(agents.id, f.coordinator.id));
    const boundary = createTaskEntityMutationBoundary({
      db,
      store: getTaskEntityStore(),
      publish: () => undefined,
    });
    const rename = (title: string) =>
      boundary.settle(
        db.transaction((tx) =>
          boundary.mutateInTransaction(tx, f.taskId, async (ownerTx) => {
            await ownerTx.update(tasks).set({ title }).where(eq(tasks.id, f.taskId));
            return { value: null, sources: ["tasks.title", "agents"] };
          }),
        ),
        [f.taskId],
      );
    try {
      await rename("Writer first");
      const claimed = await marker(f.taskId);
      expect(claimed).toBeInstanceOf(Date);
      await repair(f);
      await rename("Writer again");
      expect(await marker(f.taskId)).toEqual(claimed);
      expect(await db.select().from(userNotifications)).toHaveLength(1);

      await db
        .update(projects)
        .set({ autoResumeOnQuota: true })
        .where(eq(projects.id, f.projectId));
      await repair(f);
      expect(await marker(f.taskId)).toBeNull();
    } finally {
      boundary.evict([f.taskId]);
    }
  });

  it("ack while still red survives repeated repair and capture; recovery with no pending card enables a new episode", async () => {
    const f = await scaffoldTask(db, {
      taskStatus: "running",
      withWorker: false,
      coordinatorState: "errored",
    });
    await repair(f);
    const first = await expectProducedNotification(db, f, "taskErrored", `red:${f.taskId}`);
    const episodeMarker = await marker(f.taskId);
    await db.transaction((tx) => ackNotificationById(tx, f.userId, first.id));
    await repair(f);
    const boundary = createTaskEntityMutationBoundary({
      db,
      store: getTaskEntityStore(),
      publish: () => undefined,
    });
    try {
      await boundary.settle(
        db.transaction((tx) =>
          boundary.captureCommittedBatchInTransaction(tx, [
            { taskId: f.taskId, sources: ["agents.live"] },
          ]),
        ),
        [f.taskId],
      );
      expect(await db.select().from(userNotifications)).toHaveLength(1);
      expect((await notificationRow(db, first.id)).state).toBe("acked");
      expect(await marker(f.taskId)).toEqual(episodeMarker);
      await db
        .update(agents)
        .set({ state: "working", stoppedAt: null })
        .where(eq(agents.id, f.coordinator.id));
      await repair(f);
      expect(await marker(f.taskId)).toBeNull();
      await db.update(agents).set({ state: "errored" }).where(eq(agents.id, f.coordinator.id));
      await repair(f);
      const rows = await db.select().from(userNotifications);
      expect(rows).toHaveLength(2);
      const fresh = rows.find((row) => row.state === "pending");
      expect(fresh?.id).not.toBe(first.id);
      expect(fresh?.subjectRef).toBe(`red:${f.taskId}`);
    } finally {
      boundary.evict([f.taskId]);
    }
  });
});

describe("notification repair candidate races and pagination", () => {
  it.each([
    "todo:gone",
    "plan:gone",
    "red:gone",
    "child-status:gone:failed",
    "review:gone",
    "goal-progress:gone",
    "merge-blocked:gone",
  ])("repairs a pending %s subject whose owner is gone", async (subjectRef) => {
    const f = await scaffoldTask(db, { withWorker: false });
    const card = await raiseTestNotification(db, f, { subjectRef });
    await repair(f, card.id);
    expect((await notificationRow(db, card.id)).state).toBe("resolved");
  });

  it("due claims cap at 50 and reach the tail without claiming live leases", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const base = await raiseTestNotification(db, f);
    // Independent historical recipients avoid the one-pending-row-per-severity key.
    await db
      .update(userNotifications)
      .set({ state: "resolved" })
      .where(eq(userNotifications.id, base.id));
    const { users } = await import("@/server/db/schema");
    for (let i = 0; i < 55; i++) {
      const userId = `repair-user-${String(i).padStart(2, "0")}`;
      await db.insert(users).values({ id: userId, name: userId, email: `${userId}@test.local` });
      await db.insert(userNotifications).values({
        ...base,
        id: `repair-card-${String(i).padStart(2, "0")}`,
        userId,
        state: "pending",
        subjectRef: `todo:missing-${String(i)}`,
        conditionCheckAt: new Date(0),
      });
    }
    const first = await claimCandidates(db);
    expect(first).toHaveLength(50);
    const last = first.at(-1);
    if (!last) throw new Error("candidate missing");
    const second = await claimCandidates(db);
    expect(second).toHaveLength(5);
    expect(second.slice(0, 5).map((row) => row.notificationId)).toEqual([
      "repair-card-50",
      "repair-card-51",
      "repair-card-52",
      "repair-card-53",
      "repair-card-54",
    ]);
    expect(new Set([...first, ...second].map((row) => row.notificationId)).size).toBe(55);
    for (const candidate of second.slice(0, 5))
      await repairTaskNotificationCandidate(db, candidate);
    expect(
      await db
        .select()
        .from(userNotifications)
        .where(and(eq(userNotifications.state, "pending"), eq(userNotifications.taskId, f.taskId))),
    ).toHaveLength(50);
  });

  it("candidate rechecks an overwritten subject and ignores an acked row or deleted task", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const stale = await raiseTestNotification(db, f, { subjectRef: "review:missing" });
    const [candidate] = await claimCandidates(db);
    if (!candidate) throw new Error("candidate missing");
    const current = await raiseTestNotification(db, f);
    expect(current.id).toBe(stale.id);
    await repairTaskNotificationCandidate(db, candidate);
    expect((await notificationRow(db, current.id)).state).toBe("pending");
    await db.transaction((tx) => ackNotificationById(tx, f.userId, current.id));
    await repairTaskNotificationCandidate(db, candidate);
    expect((await notificationRow(db, current.id)).state).toBe("acked");
    await repairTaskNotificationCandidate(db, { ...candidate, taskId: "deleted-task" });
    expect(await db.select().from(userNotifications)).toHaveLength(1);
  });
});

describe("Result review notification across a park", () => {
  async function parkTask(f: ScaffoldResult): Promise<void> {
    const anchor = new Date("2026-09-05T12:00:00Z");
    await db.update(tasks).set({ dormancyStartedAt: anchor }).where(eq(tasks.id, f.taskId));
    const live = await db.select().from(agents).where(eq(agents.taskId, f.taskId));
    expect(
      await applyDormancyPark(db, {
        taskId: f.taskId,
        now: new Date("2026-09-05T12:01:00Z"),
        anchor,
        agents: live,
      }),
    ).toMatchObject({ parked: true });
    expect(await resolveTaskState(db, f.taskId)).toMatchObject({
      phase: "assess",
      assessMode: "dormant",
    });
  }

  async function resultReview() {
    const f = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await db
      .update(taskStates)
      .set({ phase: "execute", planGate: "none" })
      .where(eq(taskStates.taskId, f.taskId));
    return { ...f, ...(await seedSubmittedResult(db, f.taskId, "ready for review")) };
  }

  function raiseReview(f: ScaffoldResult) {
    return raiseTestNotification(db, f, {
      category: "taskReview",
      subjectRef: `review:${f.taskId}`,
    });
  }

  async function conditionCheck(f: ScaffoldResult): Promise<void> {
    await db
      .update(tasks)
      .set({ conditionCheckClaimToken: "condition-check" })
      .where(eq(tasks.id, f.taskId));
    await repairTaskNotificationCandidate(
      db,
      { taskId: f.taskId, cursor: `0:${f.taskId}`, notificationId: null },
      { taskClaimToken: "condition-check" },
    );
  }

  it("keeps a live review's notification through the park, reconciliation, the condition check and push", async () => {
    const f = await resultReview();
    const card = await raiseReview(f);
    await parkTask(f);
    expect((await notificationRow(db, card.id)).state).toBe("pending");
    await repair(f);
    await conditionCheck(f);
    expect((await notificationRow(db, card.id)).state).toBe("pending");
    expect(await subjectHolds(db, `review:${f.taskId}`)).toBe(true);
  });

  it("keeps a notification raised for a parked review pending", async () => {
    const f = await resultReview();
    await parkTask(f);
    const card = await raiseReview(f);
    await repair(f);
    await conditionCheck(f);
    expect((await notificationRow(db, card.id)).state).toBe("pending");
    expect(await subjectHolds(db, `review:${f.taskId}`)).toBe(true);
  });

  it("resolves the notification on an execute-parked task", async () => {
    const f = await scaffoldTask(db, {
      withWorker: false,
      taskStatus: "running",
      coordinatorState: "idle",
    });
    await parkTask(f);
    const card = await raiseReview(f);
    expect(await subjectHolds(db, `review:${f.taskId}`)).toBe(false);
    await conditionCheck(f);
    expect((await notificationRow(db, card.id)).state).toBe("resolved");
  });

  it("resolves a parked review's notification once changes are requested", async () => {
    const f = await resultReview();
    const card = await raiseReview(f);
    await parkTask(f);
    const parked = await resolveTaskState(db, f.taskId);
    if (!parked) throw new Error("parked review state missing");
    await requestResultChangesAs(db, {
      taskId: f.taskId,
      resultId: f.resultId,
      attemptId: f.attemptId,
      actor: { kind: "user", id: f.userId },
      feedback: "Please revise",
      commandId: `changes-while-parked:${f.taskId}`,
      expectedRevision: parked.revision,
      expectedCycle: parked.cycle,
    });
    expect(await resolveTaskState(db, f.taskId)).toMatchObject({ phase: "execute" });
    expect((await notificationRow(db, card.id)).state).toBe("resolved");
  });
});
