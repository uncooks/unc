import { recordHumanTaskAction } from "@/server/engine/task-participants";
import { createParticipationPeer, expectTaskParticipation } from "../helpers/task-participation";
import { formatUserMentionLink } from "@/lib/custom-link";
import { must } from "../helpers/assert";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  accounts,
  taskEffects,
  tasks,
  projects,
  members,
  userNotifications,
} from "@/server/db/schema";
import {
  ackAllNotifications,
  ackNotificationById,
  ackTaskNotifications,
  NotificationPublicationAccumulator,
  raiseNotification,
  resolveNotificationSubjects,
  listPendingCards,
  withTerminalLeaseNotificationTransaction,
  collectNotificationPublicationKeys,
} from "@/server/notifications/notifications";
import { TaskTerminalLeaseBusyError } from "@/server/task-state/terminal-lease";
import { publishUserSignalToUser } from "@/server/ui/user-hub";
import {
  deferredPublications,
  withDeferredSpawnScope,
  type DeferredPublicationStore,
} from "@/server/task-state/effects/deferred-dispatch";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, updateTaskPolicy } from "../helpers/fixtures";
import {
  notificationInput,
  notificationRow,
  raiseTestNotification,
} from "../helpers/notifications";

vi.mock("@/server/ui/user-hub", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/ui/user-hub")>()),
  publishUserSignalToUser: vi.fn(() => Promise.resolve()),
}));
let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  vi.mocked(publishUserSignalToUser).mockClear();
});
afterEach(async () => {
  await destroyTestDatabase(pglite);
});

it("fences private task notification creation and persisted inbox episodes", async () => {
  const f = await scaffoldTask(db, { withWorker: false });
  const peer = await createParticipationPeer(db, f.accountId);
  const n = await raiseTestNotification(db, { ...f, userId: peer });
  await db.update(accounts).set({ slug: "renamed-acme" }).where(eq(accounts.id, f.accountId));
  expect(await listPendingCards(db, peer, f.accountId)).toEqual([
    expect.objectContaining({ id: n.id, accountSlug: "renamed-acme" }),
  ]);
  await updateTaskPolicy(db, f.taskId, { kind: "manager" });
  expect(await listPendingCards(db, peer, f.accountId)).toEqual([]);
  expect(
    await db.transaction((tx) => raiseNotification(tx, notificationInput({ ...f, userId: peer }))),
  ).toEqual([]);
  await raiseTestNotification(db, f);
  expect(await listPendingCards(db, f.userId, f.accountId)).toHaveLength(1);
  await db.update(tasks).set({ workflowId: null }).where(eq(tasks.id, f.taskId));
  expect(await listPendingCards(db, f.userId, f.accountId)).toEqual([]);
  expect(await db.transaction((tx) => raiseNotification(tx, notificationInput(f)))).toEqual([]);
  expect(n.id).toBeTruthy();
});

describe("notification episodes", () => {
  it("retries a terminal owner transaction after rollback and publishes only its committed notification", async () => {
    const fixture = await scaffoldTask(db, { withWorker: false });
    let attempts = 0;
    await withTerminalLeaseNotificationTransaction(db, async (tx) => {
      attempts++;
      expect(await tx.select().from(userNotifications)).toEqual([]);
      collectNotificationPublicationKeys(
        tx,
        await raiseNotification(tx, {
          ...notificationInput(fixture),
          title: `attempt ${String(attempts)}`,
        }),
      );
      if (attempts === 1) throw new TaskTerminalLeaseBusyError(fixture.taskId);
    });
    expect(attempts).toBe(2);
    expect(await db.select({ title: userNotifications.title }).from(userNotifications)).toEqual([
      { title: "attempt 2" },
    ]);
    expect(publishUserSignalToUser).toHaveBeenCalledTimes(1);
  });

  it("overwrites one severity without changing its id, creation time or due time", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const amber = await raiseTestNotification(db, f, {
      category: "question",
      subjectRef: "todo:first",
    });
    const replacement = await raiseTestNotification(db, f, {
      category: "planApproval",
      subjectRef: "plan:second",
      title: "Approve",
      body: "New body",
      url: "/new",
    });
    expect(replacement).toMatchObject({
      id: amber.id,
      accountId: f.accountId,
      severity: "amber",
      category: "planApproval",
      subjectRef: "plan:second",
      title: "Approve",
      body: "New body",
      url: "/new",
      createdAt: amber.createdAt,
      pushDueAt: amber.pushDueAt,
    });
    expect(must(amber.pushDueAt, "push due").getTime() - amber.createdAt.getTime()).toBe(300_000);
    await raiseTestNotification(db, f);
    await raiseTestNotification(db, f, { category: "taskErrored", subjectRef: `red:${f.taskId}` });
    expect((await db.select().from(userNotifications)).map((row) => row.severity).sort()).toEqual([
      "amber",
      "green",
      "red",
    ]);
    expect(await db.select().from(taskEffects)).toEqual([]);
  });

  it("ack closes all severities of only the caller's task and a later raise creates an episode", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const other = await scaffoldTask(db, { withWorker: false });
    const own = await raiseTestNotification(db, f);
    const amber = await raiseTestNotification(db, f, { category: "question" });
    const stranger = await raiseTestNotification(db, f, { userId: other.userId });
    const elsewhere = await raiseTestNotification(db, other, { userId: f.userId });
    const keys = await db.transaction((tx) => ackTaskNotifications(tx, f.userId, f.taskId));
    expect(keys).toHaveLength(2);
    for (const id of [own.id, amber.id])
      expect(await notificationRow(db, id)).toMatchObject({
        state: "acked",
        pushClaimToken: null,
        pushClaimedUntil: null,
      });
    for (const id of [own.id, amber.id])
      expect((await notificationRow(db, id)).closedAt).toBeInstanceOf(Date);
    for (const id of [stranger.id, elsewhere.id])
      expect((await notificationRow(db, id)).state).toBe("pending");
    const fresh = await raiseTestNotification(db, f);
    expect(fresh.id).not.toBe(own.id);
    expect(fresh.state).toBe("pending");
    expect(await db.transaction((tx) => ackTaskNotifications(tx, f.userId, "missing"))).toEqual([]);
  });

  it("old-id ack closes the current task episode, while foreign and missing ids are no-ops", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const other = await scaffoldTask(db, { withWorker: false });
    const old = await raiseTestNotification(db, f);
    await db.transaction((tx) => ackNotificationById(tx, f.userId, old.id));
    const current = await raiseTestNotification(db, f);
    const amber = await raiseTestNotification(db, f, { category: "question" });
    expect(await db.transaction((tx) => ackNotificationById(tx, other.userId, current.id))).toEqual(
      [],
    );
    expect(await db.transaction((tx) => ackNotificationById(tx, f.userId, "missing"))).toEqual([]);
    expect((await notificationRow(db, current.id)).state).toBe("pending");
    await db.transaction((tx) => ackNotificationById(tx, f.userId, old.id));
    for (const id of [current.id, amber.id])
      expect((await notificationRow(db, id)).state).toBe("acked");
    expect(await db.transaction((tx) => ackNotificationById(tx, f.userId, old.id))).toEqual([]);
  });

  it("ackAll spans the caller's accounts and preserves another user's row", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const other = await scaffoldTask(db, { withWorker: false });
    const one = await raiseTestNotification(db, f);
    const two = await raiseTestNotification(db, other, { userId: f.userId });
    const stranger = await raiseTestNotification(db, other);
    expect(await db.transaction((tx) => ackAllNotifications(tx, f.userId))).toEqual(
      expect.arrayContaining([
        { userId: f.userId, accountId: f.accountId },
        { userId: f.userId, accountId: other.accountId },
      ]),
    );
    for (const id of [one.id, two.id]) expect((await notificationRow(db, id)).state).toBe("acked");
    expect((await notificationRow(db, stranger.id)).state).toBe("pending");
    expect(await db.transaction((tx) => ackAllNotifications(tx, f.userId))).toEqual([]);
  });

  it("resolves only the current subject and cannot resolve an already acked row", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const n = await raiseTestNotification(db, f, { category: "question", subjectRef: "todo:old" });
    await raiseTestNotification(db, f, { category: "planApproval", subjectRef: "plan:current" });
    expect(await db.transaction((tx) => resolveNotificationSubjects(tx, ["todo:old"]))).toEqual([]);
    expect((await notificationRow(db, n.id)).state).toBe("pending");
    expect(await db.transaction((tx) => resolveNotificationSubjects(tx, []))).toEqual([]);
    await db.transaction((tx) => resolveNotificationSubjects(tx, ["plan:current"]));
    expect(await notificationRow(db, n.id)).toMatchObject({
      state: "resolved",
    });
    expect((await notificationRow(db, n.id)).closedAt).toBeInstanceOf(Date);
    const current = await raiseTestNotification(db, f, { subjectRef: "todo:acked" });
    await db.transaction((tx) => ackAllNotifications(tx, f.userId));
    expect(await db.transaction((tx) => resolveNotificationSubjects(tx, ["todo:acked"]))).toEqual(
      [],
    );
    expect((await notificationRow(db, current.id)).state).toBe("acked");
  });
});

describe("notification publications", () => {
  it("accumulates keys without publishing and flushes one snapshot after the root commit", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const changes = new NotificationPublicationAccumulator();
    await db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, f.taskId)).for("update");
      changes.add(await raiseNotification(tx, notificationInput(f)));
      changes.add(await raiseNotification(tx, { ...notificationInput(f), title: "Current" }));
      expect(publishUserSignalToUser).not.toHaveBeenCalled();
    });
    expect(changes.keys()).toEqual([{ userId: f.userId, accountId: f.accountId }]);
    await changes.flush(db);
    expect(publishUserSignalToUser).toHaveBeenCalledExactlyOnceWith(
      db,
      f.accountId,
      f.userId,
      expect.objectContaining({
        type: "notificationsChanged",
        cards: [expect.objectContaining({ title: "Current" })],
      }),
    );
  });

  it("queues publication in a fence and discards a failed scope with its rolled-back row", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const store: DeferredPublicationStore = { open: true, entries: [] };
    await expect(
      deferredPublications.run(store, () =>
        withDeferredSpawnScope(() =>
          db.transaction(async (tx) => {
            await tx
              .select({ id: tasks.id })
              .from(tasks)
              .where(eq(tasks.id, f.taskId))
              .for("update");
            const changes = new NotificationPublicationAccumulator();
            changes.add(await raiseNotification(tx, notificationInput(f)));
            await changes.flush(db);
            // Queued in the transaction's own collector, which the rollback discards.
            expect(deferredPublications.getStore()?.entries).toHaveLength(1);
            expect(publishUserSignalToUser).not.toHaveBeenCalled();
            throw new Error("rollback");
          }),
        ),
      ),
    ).rejects.toThrow("rollback");
    expect(store.entries).toEqual([]);
    expect(await db.select().from(userNotifications)).toEqual([]);
    expect(publishUserSignalToUser).not.toHaveBeenCalled();
  });

  it("drains a successful deferred publication after commit and publishes an empty ack snapshot", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    await raiseTestNotification(db, f);
    const store: DeferredPublicationStore = { open: true, entries: [] };
    await deferredPublications.run(store, () =>
      db.transaction(async (tx) => {
        const changes = new NotificationPublicationAccumulator();
        changes.add(await ackTaskNotifications(tx, f.userId, f.taskId));
        await changes.flush(db);
        expect(publishUserSignalToUser).not.toHaveBeenCalled();
      }),
    );
    expect(store.entries).toHaveLength(1);
    expect(await listPendingCards(db, f.userId, f.accountId)).toEqual([]);
    store.open = false;
    for (const entry of store.entries) await entry.run(db);
    expect(publishUserSignalToUser).toHaveBeenCalledExactlyOnceWith(
      db,
      f.accountId,
      f.userId,
      expect.objectContaining({ type: "notificationsChanged", cards: [] }),
    );
  });
});

describe("human mention notifications", () => {
  async function act(
    f: Awaited<ReturnType<typeof scaffoldTask>>,
    userId: string,
    markdown?: readonly string[],
    rollback = false,
  ) {
    await db.transaction(async (tx) => {
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.taskId))
        .for("no key update");
      await recordHumanTaskAction(tx, {
        taskId: f.taskId,
        userId,
        task: { id: f.taskId, createdBy: f.userId },
        ...(markdown === undefined ? {} : { mentionSource: { markdown } }),
      });
      if (rollback) throw new Error("discard mentioned action");
    });
  }

  it("notifies only eligible mentioned members, not author/nonmember, without enrolling recipients", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const recipient = await createParticipationPeer(db, f.accountId);
    const outsider = await createParticipationPeer(db, f.accountId);
    await db.delete(members).where(eq(members.userId, outsider));
    await act(f, f.userId, [
      `[Member](${formatUserMentionLink(recipient)}) [Self](${formatUserMentionLink(f.userId)}) [Outsider](${formatUserMentionLink(outsider)}) [Repeat](${formatUserMentionLink(recipient)})`,
    ]);
    const rows = await db.select().from(userNotifications);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      userId: recipient,
      taskId: f.taskId,
      accountId: f.accountId,
      category: "mentioned",
      severity: "amber",
      subjectRef: `mention:${f.taskId}`,
      state: "pending",
      pushStatus: "queued",
      title: "testuser mentioned you",
    });
    expect(rows[0]?.body).not.toContain("user://");
    expect(rows[0]?.url).toContain(String(f.taskNumber));
    await expectTaskParticipation(db, f.taskId, f.userId);
    expect(publishUserSignalToUser).toHaveBeenCalled();
  });

  it("builds the mention body without Milkdown's empty-line placeholder", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const recipient = await createParticipationPeer(db, f.accountId);
    await act(f, f.userId, [
      `[Joe](${formatUserMentionLink(recipient)})\n\n* <br />\n\nCheck the appendix`,
    ]);
    const [row] = await db.select().from(userNotifications);
    expect(row?.body).toContain("Check the appendix");
    expect(row?.body).not.toContain("<br");
  });

  it("keeps mention processing live for an existing participant and coalesces pending amber episodes", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const author = await createParticipationPeer(db, f.accountId);
    const recipient = await createParticipationPeer(db, f.accountId);
    await act(f, author);
    const prior = await raiseTestNotification(
      db,
      { ...f, userId: recipient },
      { category: "question", subjectRef: "todo:earlier" },
    );
    await db
      .update(userNotifications)
      .set({ pushStatus: "sent" })
      .where(eq(userNotifications.id, prior.id));
    await act(f, author, [`[Recipient](${formatUserMentionLink(recipient)}) first`]);
    const first = await notificationRow(db, prior.id);
    expect(first).toMatchObject({
      category: "mentioned",
      pushStatus: "sent",
      severity: "amber",
      userId: recipient,
    });
    expect(first.pushDueAt).toEqual(prior.pushDueAt);
    await act(f, author, [`[Recipient](${formatUserMentionLink(recipient)}) second`]);
    const second = await notificationRow(db, prior.id);
    expect(second.id).toBe(first.id);
    expect(second.pushDueAt).toEqual(prior.pushDueAt);
    expect(second.body).toContain("second");
    expect(await db.select().from(userNotifications)).toHaveLength(1);
    await expectTaskParticipation(db, f.taskId, f.userId, [author]);
    await db.transaction((tx) => ackTaskNotifications(tx, recipient, f.taskId));
    await act(f, author);
    expect(await db.select().from(userNotifications)).toHaveLength(1);
    expect((await notificationRow(db, prior.id)).state).toBe("acked");
  });

  it("rolls back the participant and notification together and suppresses inaccessible-project pings", async () => {
    const f = await scaffoldTask(db, { withWorker: false });
    const author = await createParticipationPeer(db, f.accountId);
    const recipient = await createParticipationPeer(db, f.accountId);
    const text = [`[Recipient](${formatUserMentionLink(recipient)})`];
    await expect(act(f, author, text, true)).rejects.toThrow("discard mentioned action");
    await expectTaskParticipation(db, f.taskId, f.userId);
    expect(await db.select().from(userNotifications)).toEqual([]);
    expect(publishUserSignalToUser).not.toHaveBeenCalled();
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, f.projectId));
    await act(f, f.userId, text);
    expect(await db.select().from(userNotifications)).toEqual([]);
  });
});
