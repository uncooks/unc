import { GET, POST } from "@/app/api/trpc/[trpc]/route";
import { getAuth } from "@/server/auth/auth";
import { createProjectAccessBatch } from "@/server/trpc/access";
import { useFakeContentionClock } from "../helpers/contention-clock";
import { OwnerContext, lockTaskOwner } from "@/server/task-state/owner-context";
import type { WebSocket } from "ws";
import { type UserSignal } from "@/lib/user-event-wire";
import { parseUserSignalJson } from "../helpers/user-signals";
import { registerUserSubscriber, resetUserHubForTests } from "@/server/ui/user-hub";
import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { updateTaskPolicy } from "../helpers/fixtures";
import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * Tests for the sidebar's person scope on the archive: `task.countDone` returns
 * both `total` (every task) and `scoped` (one participant), so the archive
 * toggle can state its own count AND account for the teammates' archived tasks
 * it is hiding.
 *
 * `task.listDone` is deliberately NOT scoped (panes filter it client-side, so an
 * archived goal's tree can still be walked through rows the scope hides); that
 * asymmetry is asserted here too, since it's load-bearing rather than an
 * oversight.
 */
import { describe, expect, it, vi } from "vitest";
import { taskRouter } from "@/server/trpc/routers/task";
import { eq } from "drizzle-orm";
import {
  projectLinks,
  members,
  taskChildAdmissions,
  taskParticipants,
  taskStates,
  tasks,
  users,
} from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import {
  scaffoldCollabChildAdmission,
  scaffoldTask,
  signUpAndCreateOrganization,
} from "../helpers/fixtures";
import type { TestDb } from "../helpers/db";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

function ctxFor(db: TestDb, userId: string, accountId: string) {
  return {
    db,
    session: {
      session: {
        id: "sess-test",
        userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: accountId,
      },
      user: {
        id: userId,
        name: "testuser",
        email: "test@test.local",
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  };
}

/** A second member of the same org, so "someone else's task" is expressible. */
async function addTeammate(db: TestDb, accountId: string): Promise<string> {
  const userId = crypto.randomUUID();
  await db.insert(users).values({
    id: userId,
    name: "Anna Other",
    email: `anna-${userId.slice(0, 8)}@test.local`,
  });
  await db.insert(members).values({
    id: crypto.randomUUID(),
    organizationId: accountId,
    userId,
    role: "member",
    createdAt: new Date(),
  });
  return userId;
}

async function insertDoneTask(
  db: TestDb,
  opts: {
    projectId: string;
    number: number;
    createdBy: string;
    kind?: "regular";
    status?: "completed" | "failed";
  },
): Promise<string> {
  const id = crypto.randomUUID();
  await createTaskWithLifecycle(db, {
    task: withTaskExecutionPolicy({
      id,
      projectId: opts.projectId,
      number: opts.number,
      kind: opts.kind ?? "regular",
      slug: `t-${String(opts.number)}`,
      title: `done ${String(opts.number)}`,
      content: "c",
      requirePlanApproval: false,
      createdBy: opts.createdBy,

      deliveryCode: "required",
      resultRequirement: "required",
    }),
    commandId: `test:done-scope:create:${id}`,
    ingress: "browser",

    receipt: { scope: "project", scopeId: opts.projectId },
  });
  await installLegacyTaskStatusPreset(db, id, opts.status ?? "completed");
  return id;
}

it("suppresses an admitted child in Tasks-pane Done after unlink until the admission is tombstoned", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const f = await scaffoldCollabChildAdmission(db);
    // Close the running child through its lifecycle projector.
    const { appendAndProjectTaskLifecycle } = await import("@/server/lifecycle/projector");
    const [state] = await db.select().from(taskStates).where(eq(taskStates.taskId, f.child.taskId));
    if (!state) throw new Error("missing child state");
    await db.transaction((tx) =>
      appendAndProjectTaskLifecycle(tx, {
        taskId: f.child.taskId,
        dedupeKey: "test:child-done",
        previousLifecycleEventId: state.lastLifecycleEventId,
        source: "user",
        payload: { type: "TaskCompleted", cycle: state.cycle, cause: "user" },
      }),
    );
    const caller = taskRouter.createCaller(ctxFor(db, f.parent.userId, f.parent.accountId));
    const input = { projectId: f.child.projectId, tasksPaneOnly: true };
    await expect(caller.countDone(input)).resolves.toEqual({ total: 0, scoped: 0 });
    await expect(caller.listDone(input)).resolves.toEqual([]);
    await expect(caller.countDone({ ...input, tasksPaneOnly: false })).resolves.toEqual({
      total: 1,
      scoped: 1,
    });
    await db.delete(projectLinks).where(eq(projectLinks.id, f.linkId));
    await expect(caller.countDone(input)).resolves.toEqual({ total: 0, scoped: 0 });
    await expect(caller.listDone(input)).resolves.toEqual([]);
    await db
      .update(taskChildAdmissions)
      .set({ childTaskId: null })
      .where(eq(taskChildAdmissions.childTaskIdentity, f.child.taskId));
    await expect(caller.countDone(input)).resolves.toEqual({ total: 1, scoped: 1 });
    expect((await caller.listDone(input)).map(({ id }) => id)).toEqual([f.child.taskId]);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

describe("task.countDone — person scope", () => {
  it("returns total and scoped counts in one call", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const teammate = await addTeammate(db, s.accountId);
      await insertDoneTask(db, { projectId: s.projectId, number: 2, createdBy: s.userId });
      const sharedTaskId = await insertDoneTask(db, {
        projectId: s.projectId,
        number: 3,
        createdBy: teammate,
      });
      await insertDoneTask(db, { projectId: s.projectId, number: 4, createdBy: teammate });
      await db.transaction(async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, sharedTaskId))
          .for(TASK_ROW_LOCK);
        await recordHumanTaskAction(tx, { taskId: sharedTaskId, userId: s.userId });
        await recordHumanTaskAction(tx, { taskId: sharedTaskId, userId: s.userId });
      });

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));

      expect(
        await caller.countDone({
          projectId: s.projectId,
          kinds: ["regular"],
          participantUserId: s.userId,
        }),
      ).toEqual({ total: 3, scoped: 2 });
      expect(
        await caller.countDone({
          projectId: s.projectId,
          kinds: ["regular"],
          participantUserId: teammate,
        }),
      ).toEqual({ total: 3, scoped: 2 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("scoped equals total when no participant is given (the 'everyone' scope)", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const teammate = await addTeammate(db, s.accountId);
      await insertDoneTask(db, { projectId: s.projectId, number: 2, createdBy: s.userId });
      await insertDoneTask(db, { projectId: s.projectId, number: 3, createdBy: teammate });

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      expect(await caller.countDone({ projectId: s.projectId, kinds: ["regular"] })).toEqual({
        total: 2,
        scoped: 2,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the participant scope inside the requested kinds", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const teammate = await addTeammate(db, s.accountId);
      await insertDoneTask(db, { projectId: s.projectId, number: 2, createdBy: teammate });
      await insertDoneTask(db, {
        projectId: s.projectId,
        number: 3,
        createdBy: teammate,
        kind: "regular",
      });

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      await db.update(tasks).set({ source: "webhook" }).where(eq(tasks.number, 3));
      // Source panes count their own archived work, independently of workflow kind.
      expect(
        await caller.countDone({
          projectId: s.projectId,
          kinds: ["regular"],
          source: "user",
          participantUserId: s.userId,
        }),
      ).toEqual({ total: 1, scoped: 0 });
      expect(
        await caller.countDone({
          projectId: s.projectId,
          kinds: ["regular"],
          source: "webhook",
          participantUserId: s.userId,
        }),
      ).toEqual({ total: 1, scoped: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts a failure only once the user archives it", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const failedId = await insertDoneTask(db, {
        projectId: s.projectId,
        number: 2,
        createdBy: s.userId,
        status: "failed",
      });
      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));

      expect(await caller.countDone({ projectId: s.projectId, kinds: ["regular"] })).toEqual({
        total: 0,
        scoped: 0,
      });
      expect(
        (await caller.listDone({ projectId: s.projectId, kinds: ["regular"] })).map((r) => r.id),
      ).not.toContain(failedId);

      await db.update(tasks).set({ errorArchivedAt: new Date() }).where(eq(tasks.id, failedId));

      expect(await caller.countDone({ projectId: s.projectId, kinds: ["regular"] })).toEqual({
        total: 1,
        scoped: 1,
      });
      expect(
        (await caller.listDone({ projectId: s.projectId, kinds: ["regular"] })).map((r) => r.id),
      ).toContain(failedId);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("counts zero of both when the project has no archived tasks", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      expect(
        await caller.countDone({
          projectId: s.projectId,
          kinds: ["regular"],
          participantUserId: s.userId,
        }),
      ).toEqual({ total: 0, scoped: 0 });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.countDone / task.listDone — tasksPaneOnly", () => {
  it("leaves out goal children and non-user sources, in the count and the rows alike", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const plain = await insertDoneTask(db, {
        projectId: s.projectId,
        number: 2,
        createdBy: s.userId,
      });
      const goalChild = await insertDoneTask(db, {
        projectId: s.projectId,
        number: 3,
        createdBy: s.userId,
      });
      const scheduled = await insertDoneTask(db, {
        projectId: s.projectId,
        number: 4,
        createdBy: s.userId,
      });
      // Goal children stay with their goal; source owns the remaining rows.
      await updateTaskPolicy(db, goalChild, { goalTaskId: s.taskId });
      await updateTaskPolicy(db, scheduled, { source: "schedule" });

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const base = { projectId: s.projectId, kinds: ["regular" as const] };

      expect(await caller.countDone({ ...base, tasksPaneOnly: true })).toEqual({
        total: 1,
        scoped: 1,
      });
      expect(
        (await caller.listDone({ ...base, tasksPaneOnly: true })).map((row) => row.id),
      ).toEqual([plain]);

      // Without it, every archived row of the kind is still there, which the
      // source archives rely on.
      expect(await caller.countDone(base)).toEqual({ total: 3, scoped: 3 });
      expect((await caller.listDone(base)).map((row) => row.id)).toEqual([
        scheduled,
        goalChild,
        plain,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.listDone — unscoped by creator", () => {
  it("returns every creator's archived rows, so panes can walk trees through hidden ones", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const teammate = await addTeammate(db, s.accountId);
      const mine = await insertDoneTask(db, {
        projectId: s.projectId,
        number: 2,
        createdBy: s.userId,
      });
      const theirs = await insertDoneTask(db, {
        projectId: s.projectId,
        number: 3,
        createdBy: teammate,
      });

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const rows = await caller.listDone({ projectId: s.projectId, kinds: ["regular"] });
      const ids = rows.map((r) => r.id);
      expect(ids).toContain(mine);
      expect(ids).toContain(theirs);
      // Every row carries its creator, which is what the client filter keys on.
      expect(rows.find((r) => r.id === theirs)?.createdBy).toBe(teammate);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task.listDone — order", () => {
  it("lists the most recently finished first, then the newest number", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { taskStatus: "running", taskNumber: 1, taskSlug: "t-1" });
      const done = async (number: number) =>
        insertDoneTask(db, { projectId: s.projectId, number, createdBy: s.userId });
      const oldNumberLateFinish = await done(2);
      const newNumberEarlyFinish = await done(3);
      const tieLow = await done(4);
      const tieHigh = await done(5);
      const finish = async (id: string, iso: string) =>
        db
          .update(taskStates)
          .set({ finishedAt: new Date(iso) })
          .where(eq(taskStates.taskId, id));
      await finish(oldNumberLateFinish, "2026-09-07T12:30:00Z");
      await finish(newNumberEarlyFinish, "2026-09-07T12:00:00Z");
      await finish(tieLow, "2026-09-07T12:10:00Z");
      await finish(tieHigh, "2026-09-07T12:10:00Z");

      const caller = taskRouter.createCaller(ctxFor(db, s.userId, s.accountId));
      const rows = await caller.listDone({ projectId: s.projectId, kinds: ["regular"] });
      expect(rows.map((r) => r.id)).toEqual([
        oldNumberLateFinish,
        tieHigh,
        tieLow,
        newNumberEarlyFinish,
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("task participation publication", () => {
  it("publishes the first membership before list invalidation, preserves owners and rolls back atomically", async () => {
    const { db, pglite } = await createTestDatabase();
    resetUserHubForTests();
    try {
      const s = await scaffoldTask(db);
      const teammate = await addTeammate(db, s.accountId);
      const rolledBack = await addTeammate(db, s.accountId);
      const signals: UserSignal[] = [];
      registerUserSubscriber(s, {
        readyState: 1,
        send(data: string) {
          const signal = parseUserSignalJson(data);
          if (signal) signals.push(signal);
        },
      } as never as WebSocket);
      const { db: observed, queries } = observeTestDatabase(pglite);
      const act = async (userId: string, abort = false) =>
        observed.transaction(async (tx) => {
          const owners = OwnerContext.open(tx);
          await lockTaskOwner(tx, owners, s.taskId, "no_key_update");
          await recordHumanTaskAction(tx, { taskId: s.taskId, userId });
          expect(signals).toEqual([]);
          if (abort) throw new Error("discard participation");
        });
      await act(s.userId);
      // The already-loaded creator needs only the task lock, not a membership write/read.
      expect(queries.filter((query) => !/^(begin|commit)\b/i.test(query.sql.trim()))).toHaveLength(
        1,
      );
      expect(queries.some((query) => query.sql.includes("task_participants"))).toBe(false);
      expect(signals).toEqual([]);
      expect(
        await db
          .select({ role: taskParticipants.role })
          .from(taskParticipants)
          .where(eq(taskParticipants.taskId, s.taskId)),
      ).toEqual([{ role: "owner" }]);
      const before = await taskRouter
        .createCaller(ctxFor(db, s.userId, s.accountId))
        .entity({ projectId: s.projectId, id: s.taskId });
      await act(teammate);
      const frame = signals.find((signal) => signal.type === "TaskEntityChanged");
      expect(frame).toMatchObject({
        fromVersion: before?.version,
        entity: { participantUserIds: [s.userId, teammate].sort() },
      });
      if (!frame) throw new Error("membership frame missing");
      expect(frame.toVersion).toBeGreaterThan(before?.version ?? 0);
      expect(signals.findIndex((signal) => signal.type === "TaskEntityChanged")).toBeLessThan(
        signals.findIndex((signal) => signal.type === "taskListChanged"),
      );
      const entity = await taskRouter
        .createCaller(ctxFor(db, s.userId, s.accountId))
        .entity({ projectId: s.projectId, id: s.taskId });
      expect(entity?.participantUserIds).toEqual([s.userId, teammate].sort());
      signals.length = 0;
      await act(teammate);
      expect(signals).toEqual([]);
      await expect(act(rolledBack, true)).rejects.toThrow("discard participation");
      expect(signals).toEqual([]);
      expect(
        await db
          .select({ userId: taskParticipants.userId })
          .from(taskParticipants)
          .where(eq(taskParticipants.taskId, s.taskId)),
      ).toHaveLength(2);
      expect(
        (
          await taskRouter
            .createCaller(ctxFor(db, s.userId, s.accountId))
            .entity({ projectId: s.projectId, id: s.taskId })
        )?.version,
      ).toBe(entity?.version);
      await act("");
      await act("unknown");
      expect(signals).toEqual([]);
    } finally {
      resetUserHubForTests();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("project access in a browser batch", () => {
  it("shares one plain membership SELECT across done and slice snapshots, only in a query batch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "batch@test.local",
        password: "password12345",
        handle: "batch",
        organizationHandle: "batch-org",
      });
      const { projectId, taskId } = await scaffoldTask(db, { accountId: organizationId, userId });
      const { queries } = observeTestDatabase(pglite);
      const accessSql = () =>
        queries.filter((q) => /from "projects" inner join "members"/i.test(q.sql));
      const batch = async (calls: [string, object][], mutation = false) => {
        queries.length = 0;
        const url = new URL("http://localhost/api/trpc/" + calls.map(([path]) => path).join(","));
        url.searchParams.set("batch", "1");
        const inputs = JSON.stringify(
          Object.fromEntries(calls.map(([, json], i) => [i, { json }])),
        );
        if (!mutation) url.searchParams.set("input", inputs);
        const requestHeaders = new Headers(headers);
        requestHeaders.set("content-type", "application/json");
        return mutation
          ? POST(new Request(url, { method: "POST", headers: requestHeaders, body: inputs }))
          : GET(new Request(url, { headers: requestHeaders }));
      };
      const res = await batch([
        ["task.countDone", { projectId }],
        ["task.listDone", { projectId, tasksPaneOnly: true }],
        ["task.planSlice", { projectId, taskId }],
        ["task.todoSlice", { projectId, taskId }],
      ]);
      expect(res.status, await res.text()).toBe(200);
      expect(accessSql()).toHaveLength(1);
      expect(accessSql()[0]?.sql).not.toMatch(
        /account_integrations|jsonb_array_elements|secrets|branch_rules_cache/i,
      );
      const missing = crypto.randomUUID();
      const mixed = await batch([
        ["task.countDone", { projectId }],
        ["task.countDone", { projectId: missing }],
      ]);
      expect(mixed.status).toBe(207);
      expect(accessSql()).toHaveLength(2);
      const mutation: [string, object] = [
        "project.setWakeBots",
        { projectId: missing, accountIntegrationId: "absent", keep: [], add: [] },
      ];
      expect((await batch([mutation, mutation], true)).status).toBe(404);
      expect(accessSql()).toHaveLength(2);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("retries a transient lookup, retains the batch witness after revocation, and denies a new request", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { projectId, userId, accountId, membershipId } = await scaffoldTask(db);
      const ctx = ctxFor(db, userId, accountId);
      const projectAccessBatch = createProjectAccessBatch(db);
      const caller = taskRouter.createCaller({ ...ctx, projectAccessBatch });
      const input = { projectId, tasksPaneOnly: true };
      const clock = useFakeContentionClock();
      const failure = Object.assign(new Error("serialization failure"), { code: "40001" });
      const select = vi.spyOn(db, "select").mockImplementationOnce(() => {
        throw failure;
      });
      try {
        expect(await caller.countDone(input)).toMatchObject({ total: 0 });
        expect(clock.sleep).toHaveBeenCalledTimes(1);
      } finally {
        select.mockRestore();
        clock.restore();
      }
      await db.delete(members).where(eq(members.id, membershipId));
      expect(await caller.listDone(input)).toEqual([]);
      const denied = { code: "NOT_FOUND" };
      await expect(
        taskRouter
          .createCaller({ ...ctxFor(db, "other", accountId), projectAccessBatch })
          .listDone(input),
      ).rejects.toMatchObject(denied);
      await expect(
        taskRouter
          .createCaller({ ...ctx, projectAccessBatch: createProjectAccessBatch(db) })
          .listDone(input),
      ).rejects.toMatchObject(denied);
      await expect(taskRouter.createCaller(ctx).listDone(input)).rejects.toMatchObject(denied);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
