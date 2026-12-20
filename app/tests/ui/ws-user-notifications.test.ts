import { createRepositoryDeletion } from "@/server/engine/repository-deletion";
import { eq } from "drizzle-orm";
import { drainDueJob, drainRetentionJobs } from "../helpers/drain-due-job";
import { once } from "node:events";
import { ulid } from "ulid";
import WebSocket from "ws";
import { describe, expect, it } from "vitest";
import {
  accounts,
  agents,
  members,
  tasks,
  taskStates,
  userNotifications,
} from "@/server/db/schema";
import * as commands from "@/server/runtime/commands";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { RUNTIME_PROTOCOL_VERSION, type RuntimeCommandBody } from "@/server/runtime/protocol";
import { getAuth } from "@/server/auth/auth";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { parseUserSignalJson, type UserSignal } from "@/lib/user-event-wire";
import { publishNotificationSnapshots } from "@/server/notifications/notifications";
import { publishUserSignal } from "@/server/ui/user-hub";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { must } from "../helpers/assert";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import {
  scaffoldTask,
  signUpAndCreateOrganization,
  type ScaffoldResult,
} from "../helpers/fixtures";
import { checkedSpyOn, runSendBoundary } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { FIXTURE_GIT_ROUTE, seedVerifiedGitCoordinator } from "../helpers/verified-git-execution";
import { raiseTestNotification } from "../helpers/notifications";
import { startUserWsTestServer } from "../helpers/user-ws-server";

function inbox(ws: WebSocket) {
  const frames: UserSignal[] = [];
  const listeners = new Set<() => void>();
  ws.on("message", (raw: WebSocket.RawData) => {
    const text = Buffer.isBuffer(raw)
      ? raw.toString("utf8")
      : raw instanceof ArrayBuffer
        ? Buffer.from(raw).toString("utf8")
        : Buffer.concat(raw).toString("utf8");
    const signal = parseUserSignalJson(text);
    if (signal) {
      frames.push(signal);
      for (const listener of listeners) listener();
    }
  });
  return {
    frames,
    wait: (predicate: (frames: UserSignal[]) => boolean) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error("notification frame timeout"));
        }, 5000);
        function check() {
          if (predicate(frames)) {
            clearTimeout(timer);
            listeners.delete(check);
            resolve();
          }
        }
        listeners.add(check);
        check();
      }),
  };
}
function notificationFrames(frames: UserSignal[]) {
  return frames.filter(
    (frame): frame is Extract<UserSignal, { type: "notificationsChanged" }> =>
      frame.type === "notificationsChanged",
  );
}
function socket(port: number, headers: Headers) {
  return new WebSocket(`ws://127.0.0.1:${String(port)}/ws/user`, {
    headers: { Origin: resolvePublicOrigin(), Cookie: headers.get("cookie") ?? "" },
  });
}
async function closeSocket(ws: WebSocket | undefined) {
  if (!ws || ws.readyState === WebSocket.CLOSED) return;
  const closed = once(ws, "close");
  ws.close();
  await closed;
}

// Each barrier must follow the latest targeted publication on the same socket.
async function flushSockets(db: TestDb, accountId: string, clients: ReturnType<typeof inbox>[]) {
  const waits = clients.map((client) => {
    const offset = client.frames.length;
    return client.wait((frames) =>
      frames.slice(offset).some((f) => f.type === "projectListChanged"),
    );
  });
  await publishUserSignal(db, accountId, { type: "projectListChanged" });
  await Promise.all(waits);
}

async function retainAfterCleanup(
  db: TestDb,
  f: ScaffoldResult,
  notificationId: string,
  clients: ReturnType<typeof inbox>[],
) {
  const agentId = String(f.coordinator.id);
  const { runtimeId } = await createTestRuntime(db, { accountId: f.accountId });
  const owner = {
    runtimeId,
    executionGeneration: 2,
    turnIncarnationId: crypto.randomUUID(),
    worktreePath: `/repos/worktrees/github.com-o-r/${agentId}`,
    sessionId: `session-${agentId}`,
  };
  await seedVerifiedGitCoordinator(db, f);
  await db.update(agents).set(owner).where(eq(agents.id, f.coordinator.id));
  await db
    .update(taskStates)
    .set({ finishedAt: new Date(Date.now() - 40 * 86400_000) })
    .where(eq(taskStates.taskId, f.taskId));

  async function expectPending(now?: Date) {
    const batch = await drainDueJob(db, "task-data-retention", now);
    expect(batch.errors.map((error) => error.message)).toEqual(["Runtime cleanup is pending"]);
    const [task] = await db
      .select({ retry: tasks.taskDataRetentionRetryNotBefore })
      .from(tasks)
      .where(eq(tasks.id, f.taskId));
    expect(await db.select().from(agents).where(eq(agents.id, f.coordinator.id))).toMatchObject([
      { ...owner, executionRepo: FIXTURE_GIT_ROUTE },
    ]);
    expect(
      await db.select().from(userNotifications).where(eq(userNotifications.id, notificationId)),
    ).toMatchObject([{ state: "pending", taskId: f.taskId, userId: f.userId }]);
    await flushSockets(db, f.accountId, clients);
    expect(clients.map((client) => notificationFrames(client.frames).length)).toEqual([1, 1, 2]);
    return must(task?.retry, "missing retention retry");
  }

  const address = {
    expectedExecutionGeneration: owner.executionGeneration,
    expectedSpawnIncarnationId: owner.turnIncarnationId,
    worktreePath: owner.worktreePath,
  };
  const send = checkedSpyOn(commands, "sendRuntimeCommand");
  try {
    const reconnectAt = await expectPending();
    expect(send).not.toHaveBeenCalled();

    await connectTestRuntime(db, runtimeId);
    const dispatched: { runtimeId: string; command: RuntimeCommandBody; commandId: string }[] = [];
    let purgeRejected = false;
    send.mockImplementation(async (...args) => {
      const [destination, command, , , id, , fence] = args;
      const commandId = must(id, "missing cleanup command id");
      if (!fence) throw new Error("unfenced cleanup command");
      const before = dispatched.length;
      await runSendBoundary(args, () => {
        dispatched.push({ runtimeId: destination, command, commandId });
      });
      if (dispatched.length !== before + 1) throw new Error("expected one fenced cleanup send");
      if (command.type === "PurgeAgentSession" && !purgeRejected) {
        purgeRejected = true;
        throw new commands.CommandAckRejectedError(commandId, "purge rejected");
      }
      return { v: RUNTIME_PROTOCOL_VERSION, kind: "commandAck", commandId, accepted: true };
    });
    const retryAt = await expectPending(reconnectAt);
    expect(purgeRejected).toBe(true);
    const refused = dispatched.splice(0);
    expect(refused.map(({ runtimeId, command }) => [runtimeId, command])).toEqual([
      [
        runtimeId,
        { type: "RemoveWorktree", expectedAgentId: agentId, ...address, ...FIXTURE_GIT_ROUTE },
      ],
      [
        runtimeId,
        { type: "PurgeAgentSession", taskId: f.taskId, agentId, ...address, ...FIXTURE_GIT_ROUTE },
      ],
    ]);
    expect(new Set(refused.map((entry) => entry.commandId)).size).toBe(2);

    expect((await drainRetentionJobs(db, retryAt)).tasksDeleted).toBe(1);
    expect(dispatched).toEqual(refused);
    expect(await db.select().from(tasks).where(eq(tasks.id, f.taskId))).toEqual([]);
  } finally {
    send.mockRestore();
    resetRuntimeConnectionsForTests();
  }
}

describe("notification snapshots over /ws/user", () => {
  it("sends every membership's snapshot including an empty account and excludes another member's cards", async () => {
    const { db, pglite } = await createTestDatabase();
    const server = await startUserWsTestServer();
    let ws: WebSocket | undefined;
    try {
      const auth = await getAuth();
      const a = await signUpAndCreateOrganization({
        auth,
        email: "cards-ws-a@test.local",
        password: "password12345",
        handle: "cards-ws-a",
        organizationHandle: "cards-ws-a",
      });
      const b = await signUpAndCreateOrganization({
        auth,
        email: "cards-ws-b@test.local",
        password: "password12345",
        handle: "cards-ws-b",
        organizationHandle: "cards-ws-b",
      });
      const empty = ulid();
      await db
        .insert(accounts)
        .values({ id: empty, slug: `empty-${empty}`, createdAt: new Date() });
      await db.insert(members).values([
        {
          id: ulid(),
          userId: a.userId,
          organizationId: b.organizationId,
          role: "member",
          createdAt: new Date(),
        },
        {
          id: ulid(),
          userId: a.userId,
          organizationId: empty,
          role: "member",
          createdAt: new Date(),
        },
      ]);
      const fa = await scaffoldTask(db, {
        userId: a.userId,
        accountId: a.organizationId,
        withWorker: false,
      });
      const fb = await scaffoldTask(db, {
        userId: b.userId,
        accountId: b.organizationId,
        withWorker: false,
      });
      const first = await raiseTestNotification(db, fa);
      const second = await raiseTestNotification(db, fb, { userId: a.userId });
      const foreign = await raiseTestNotification(db, fb);
      ws = socket(server.port, a.headers);
      const received = inbox(ws);
      await received.wait((frames) => notificationFrames(frames).length === 3);
      const snapshots = notificationFrames(received.frames);
      expect(snapshots.map((s) => s.accountId).sort()).toEqual(
        [a.organizationId, b.organizationId, empty].sort(),
      );
      expect(snapshots.find((s) => s.accountId === empty)?.cards).toEqual([]);
      expect(
        snapshots
          .flatMap((s) => s.cards)
          .map((card) => card.id)
          .sort(),
      ).toEqual([first.id, second.id].sort());
      expect(snapshots.flatMap((s) => s.cards).map((card) => card.id)).not.toContain(foreign.id);
      for (const snapshot of snapshots) {
        expect(snapshot.issuedAt).toBeInstanceOf(Date);
        for (const card of snapshot.cards) expect(card.createdAt).toBeInstanceOf(Date);
      }
    } finally {
      await closeSocket(ws);
      await server.close();
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["ack", "project deletion", "task retention"] as const)(
    "publishes committed %s to the user's second client without notifying another member",
    async (removal) => {
      const { db, pglite } = await createTestDatabase();
      const server = await startUserWsTestServer();
      const sockets: WebSocket[] = [];
      try {
        const auth = await getAuth();
        const a = await signUpAndCreateOrganization({
          auth,
          email: "cards-ack-a@test.local",
          password: "password12345",
          handle: "cards-ack-a",
          organizationHandle: "cards-ack-a",
        });
        const b = await signUpAndCreateOrganization({
          auth,
          email: "cards-ack-b@test.local",
          password: "password12345",
          handle: "cards-ack-b",
          organizationHandle: "cards-ack-b",
        });
        await db.insert(members).values({
          id: ulid(),
          userId: b.userId,
          organizationId: a.organizationId,
          role: "member",
          createdAt: new Date(),
        });
        const f = await scaffoldTask(db, {
          userId: a.userId,
          accountId: a.organizationId,
          withoutCheckout: true,
          withWorker: false,
          ...(removal === "task retention"
            ? { taskStatus: "completed" as const, coordinatorState: "unknown" as const }
            : {}),
        });
        const n = await raiseTestNotification(db, f);
        const first = socket(server.port, a.headers);
        const second = socket(server.port, a.headers);
        const stranger = socket(server.port, b.headers);
        sockets.push(first, second, stranger);
        const received = sockets.map(inbox);
        await Promise.all(
          received.map((client, index) =>
            client.wait((frames) => notificationFrames(frames).length === (index === 2 ? 2 : 1)),
          ),
        );
        const ctx = await createTRPCContext(a.headers);
        ctx.db = db;
        const caller = appRouter.createCaller(ctx);
        if (removal === "ack") await caller.notifications.ackById({ notificationId: n.id });
        else if (removal === "project deletion")
          await createRepositoryDeletion(db).remove({
            target: { kind: "project", accountId: f.accountId, projectId: f.projectId },
            actorUserId: f.userId,
            forceAbandonSlackCanvases: false,
            forceAbandonSlackTokens: false,
          });
        else {
          for (const client of received.slice(0, 2)) {
            expect(notificationFrames(client.frames)).toMatchObject([
              { accountId: a.organizationId, cards: [{ id: n.id }] },
            ]);
          }
          const other = must(received[2], "stranger inbox missing");
          expect(notificationFrames(other.frames).flatMap((frame) => frame.cards)).toEqual([]);
          await retainAfterCleanup(db, f, n.id, received);
        }
        for (const client of received.slice(0, 2)) {
          await client.wait((frames) => notificationFrames(frames).length === 2);
          expect(notificationFrames(client.frames)[1]).toMatchObject({
            accountId: a.organizationId,
            cards: [],
          });
        }
        const other = must(received[2], "stranger inbox missing");
        await flushSockets(db, a.organizationId, [other]);
        expect(notificationFrames(other.frames)).toHaveLength(2);
        await publishNotificationSnapshots(db, [{ userId: a.userId, accountId: a.organizationId }]);
        expect((await caller.notifications.list()).accounts[0]?.cards).toEqual([]);
      } finally {
        for (const ws of sockets) await closeSocket(ws);
        await server.close();
        await destroyTestDatabase(pglite);
      }
    },
  );
});
