import { publishRuntimeUsage } from "@/server/engine/user-signals";
import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import type { WebSocket } from "ws";
import { members, runtimes, tasks, uiMembershipInvalidations } from "@/server/db/schema";
import {
  runAuthorizedUiTaskFanout,
  runAuthorizedUiTaskFanoutInTransaction,
  runAuthorizedUserSignalFanout,
  withMembershipFanoutBatch,
  appendMembershipFanoutFinal,
} from "@/server/ui/membership-authority";
import {
  publishUserSignal,
  publishUserSignalInTransaction,
  registerUserSubscriber,
  resetUserHubForTests,
} from "@/server/ui/user-hub";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { insertTaskWithBaselineState, seedProjectFixture } from "../helpers/postgres-task-state";

class MockWebSocket {
  readyState = 1;
  sentMessages: string[] = [];
  closes: { code: number; reason: string }[] = [];

  send(data: string): void {
    this.sentMessages.push(data);
  }

  close(code: number, reason: string): void {
    this.closes.push({ code, reason });
    this.readyState = 2;
  }
}

function asWs(socket: MockWebSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types
  return socket as unknown as WebSocket;
}

describePostgres("UI offboarding fan-out under real concurrency", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;

  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "ui_offboard", schema: { kind: "app" } });
    seeder = await env.session("seeder");
  }, 180_000);

  afterAll(async () => {
    resetUserHubForTests();
    await env.destroy();
  });

  it("linearizes a queued frame before membership deletion and denies every later instance", async () => {
    const fixture = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 1 });
    const membershipId = `member-${fixture.userId}`;
    await seeder.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'member', now())`,
      [membershipId, fixture.accountId, fixture.userId],
    );
    const fanoutInstance = await env.session("fanout-instance");
    const removalInstance = await env.session("removal-instance");
    const fanoutQueued = barrier();
    const allowFanoutCommit = barrier();
    let sent = 0;
    let rejected = 0;
    const identity = {
      membershipId,
      accountId: fixture.accountId,
      userId: fixture.userId,
      projectId: fixture.projectId,
    };

    const firstFanout = fanoutInstance.db.transaction(async (tx) => {
      await runAuthorizedUiTaskFanoutInTransaction(tx, taskId, [
        {
          identity,
          send: () => {
            sent += 1;
          },
          reject: () => {
            rejected += 1;
          },
        },
      ]);
      fanoutQueued.release();
      await allowFanoutCommit.wait;
    });
    await fanoutQueued.wait;
    expect(sent).toBe(1);
    expect(rejected).toBe(0);

    const removal = removalInstance.db.transaction(async (tx) => {
      await tx.insert(uiMembershipInvalidations).values({
        membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      });
      await tx.delete(members).where(eq(members.id, membershipId));
    });
    const blockers = await env.waitUntilBlocked(removalInstance);
    expect(blockers).toContain(fanoutInstance.pid);
    expect(await settleState(removal)).toBe("pending");

    allowFanoutCommit.release();
    await firstFanout;
    await removal;
    await env.assertNotBlocked(removalInstance);

    const durable = await env.readCommitted<{
      membership_id: string;
      account_id: string;
      user_id: string;
    }>(
      `SELECT membership_id, account_id, user_id
         FROM ui_membership_invalidations
        WHERE membership_id = $1`,
      [membershipId],
    );
    expect(durable).toEqual([
      {
        membership_id: membershipId,
        account_id: fixture.accountId,
        user_id: fixture.userId,
      },
    ]);

    await runAuthorizedUiTaskFanout(fanoutInstance.db, taskId, [
      {
        identity,
        send: () => {
          sent += 1;
        },
        reject: () => {
          rejected += 1;
        },
      },
    ]);
    expect(sent).toBe(1);
    expect(rejected).toBe(1);

    await Promise.all([fanoutInstance.end(), removalInstance.end()]);
  });

  it("holds consolidated group admission through synchronous sends and rejects removal-first groups", async () => {
    const fixture = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 8 });
    const membershipId = `member-${fixture.userId}`;
    await seeder.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at) VALUES ($1,$2,$3,'member',now())`,
      [membershipId, fixture.accountId, fixture.userId],
    );
    const fanout = await env.session("group-fanout");
    const removal = await env.session("group-removal");
    const identity = {
      membershipId,
      accountId: fixture.accountId,
      userId: fixture.userId,
      projectId: fixture.projectId,
    };
    const admitted = barrier();
    const allowCommit = barrier();
    const events: string[] = [];
    const emit = (hold = false) =>
      withMembershipFanoutBatch(fanout.db, async () => {
        await runAuthorizedUiTaskFanout(fanout.db, taskId, [
          { identity, send: () => events.push("task"), reject: () => events.push("reject task") },
        ]);
        await runAuthorizedUserSignalFanout(
          fanout.db,
          fixture.accountId,
          { kind: "task", taskId, projectId: fixture.projectId },
          [{ identity, send: () => events.push("user"), reject: () => events.push("reject user") }],
        );
        if (hold)
          await appendMembershipFanoutFinal(fanout.db, {
            statement: () => async () => {
              admitted.release();
              await allowCommit.wait;
            },
            settled: () => undefined,
          });
      });
    const sending = emit(true);
    await admitted.wait;
    const deleting = removal.query(`DELETE FROM members WHERE id=$1`, [membershipId]);
    expect(await env.waitUntilBlocked(removal)).toContain(fanout.pid);
    expect(await settleState(deleting)).toBe("pending");
    expect(events).toEqual(["task", "user"]);
    allowCommit.release();
    await sending;
    await deleting;
    await emit();
    expect(events).toEqual(["task", "user", "reject task", "reject user"]);
    await Promise.all([fanout.end(), removal.end()]);
  });

  it("publishes taskCardChanged for an exact current membership", async () => {
    resetUserHubForTests();
    const fixture = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 2 });
    const membershipId = `member-${fixture.userId}`;
    await seeder.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'member', now())`,
      [membershipId, fixture.accountId, fixture.userId],
    );
    const fanoutInstance = await env.session("user-fanout-authorized");
    const socket = new MockWebSocket();
    registerUserSubscriber(
      {
        membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      },
      asWs(socket),
    );

    await publishUserSignal(fanoutInstance.db, fixture.accountId, {
      type: "taskCardChanged",
      projectId: fixture.projectId,
      taskId,
      card: null,
    });

    expect(socket.sentMessages).toEqual([
      JSON.stringify({
        type: "taskCardChanged",
        projectId: fixture.projectId,
        taskId,
        card: null,
      }),
    ]);
    expect(socket.closes).toEqual([]);
    resetUserHubForTests();
    await fanoutInstance.end();
  });

  it("rejects project and task references outside the subscriber's exact account", async () => {
    resetUserHubForTests();
    const fixture = await seedProjectFixture(seeder);
    const foreign = await seedProjectFixture(seeder);
    const foreignTaskId = await insertTaskWithBaselineState(seeder, foreign, { number: 5 });
    const membershipId = `member-${fixture.userId}`;
    await seeder.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'member', now())`,
      [membershipId, fixture.accountId, fixture.userId],
    );
    const fanoutInstance = await env.session("user-fanout-foreign-scope");
    const identity = {
      membershipId,
      accountId: fixture.accountId,
      userId: fixture.userId,
    };
    const projectSocket = new MockWebSocket();
    registerUserSubscriber(identity, asWs(projectSocket));

    await publishUserSignal(fanoutInstance.db, fixture.accountId, {
      type: "workflowChanged",
      projectId: foreign.projectId,
    });
    expect(projectSocket.sentMessages).toEqual([]);
    expect(projectSocket.closes).toEqual([{ code: 1008, reason: "Authorization revoked" }]);

    resetUserHubForTests();
    const taskSocket = new MockWebSocket();
    registerUserSubscriber(identity, asWs(taskSocket));
    await publishUserSignal(fanoutInstance.db, fixture.accountId, {
      type: "taskCardChanged",
      projectId: fixture.projectId,
      taskId: foreignTaskId,
      card: null,
    });
    expect(taskSocket.sentMessages).toEqual([]);
    expect(taskSocket.closes).toEqual([{ code: 1008, reason: "Authorization revoked" }]);

    // A project of this account under deletion is withheld, but the member's
    // socket, which carries all of their organizations, stays open.
    resetUserHubForTests();
    const ownTaskId = await insertTaskWithBaselineState(seeder, fixture, { number: 6 });
    await seeder.query("UPDATE projects SET canvas_deletion_started_at = now() WHERE id = $1", [
      fixture.projectId,
    ]);
    const deletingSocket = new MockWebSocket();
    registerUserSubscriber(identity, asWs(deletingSocket));
    await publishUserSignal(fanoutInstance.db, fixture.accountId, {
      type: "workflowChanged",
      projectId: fixture.projectId,
    });
    await publishUserSignal(fanoutInstance.db, fixture.accountId, {
      type: "taskCardChanged",
      projectId: fixture.projectId,
      taskId: ownTaskId,
      card: null,
    });
    expect(deletingSocket.sentMessages).toEqual([]);
    expect(deletingSocket.closes).toEqual([]);

    resetUserHubForTests();
    await fanoutInstance.end();
  });

  it("queues taskCardChanged before a concurrent removal can commit", async () => {
    resetUserHubForTests();
    const fixture = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 3 });
    const membershipId = `member-${fixture.userId}`;
    await seeder.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'member', now())`,
      [membershipId, fixture.accountId, fixture.userId],
    );
    const fanoutInstance = await env.session("user-fanout-first");
    const removalInstance = await env.session("user-removal-second");
    const fanoutQueued = barrier();
    const allowFanoutCommit = barrier();
    const socket = new MockWebSocket();
    registerUserSubscriber(
      {
        membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      },
      asWs(socket),
    );
    const signal = {
      type: "taskCardChanged" as const,
      projectId: fixture.projectId,
      taskId,
      card: null,
    };

    const publication = fanoutInstance.db.transaction(async (tx) => {
      await publishUserSignalInTransaction(tx, fixture.accountId, signal);
      fanoutQueued.release();
      await allowFanoutCommit.wait;
    });
    await fanoutQueued.wait;
    expect(socket.sentMessages).toEqual([JSON.stringify(signal)]);

    const removal = removalInstance.db.transaction(async (tx) => {
      await tx.insert(uiMembershipInvalidations).values({
        membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      });
      await tx.delete(members).where(eq(members.id, membershipId));
    });
    const blockers = await env.waitUntilBlocked(removalInstance);
    expect(blockers).toContain(fanoutInstance.pid);
    expect(await settleState(removal)).toBe("pending");

    allowFanoutCommit.release();
    await publication;
    await removal;
    await publishUserSignal(fanoutInstance.db, fixture.accountId, signal);
    expect(socket.sentMessages).toHaveLength(1);
    expect(socket.closes).toEqual([{ code: 1008, reason: "Authorization revoked" }]);

    resetUserHubForTests();
    await Promise.all([fanoutInstance.end(), removalInstance.end()]);
  });

  it("sends zero when removal commits before taskCardChanged admission", async () => {
    resetUserHubForTests();
    const fixture = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 4 });
    const membershipId = `member-${fixture.userId}`;
    await seeder.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'member', now())`,
      [membershipId, fixture.accountId, fixture.userId],
    );
    const fanoutInstance = await env.session("user-fanout-second");
    const removalInstance = await env.session("user-removal-first");
    const removalLocked = barrier();
    const allowRemovalCommit = barrier();
    const socket = new MockWebSocket();
    registerUserSubscriber(
      {
        membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      },
      asWs(socket),
    );
    const signal = {
      type: "taskCardChanged" as const,
      projectId: fixture.projectId,
      taskId,
      card: null,
    };

    const removal = removalInstance.db.transaction(async (tx) => {
      await tx.insert(uiMembershipInvalidations).values({
        membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      });
      await tx.delete(members).where(eq(members.id, membershipId));
      removalLocked.release();
      await allowRemovalCommit.wait;
    });
    await removalLocked.wait;
    const publication = publishUserSignal(fanoutInstance.db, fixture.accountId, signal);
    const blockers = await env.waitUntilBlocked(fanoutInstance);
    expect(blockers).toContain(removalInstance.pid);
    expect(await settleState(publication)).toBe("pending");

    allowRemovalCommit.release();
    await removal;
    await publication;
    expect(socket.sentMessages).toEqual([]);
    expect(socket.closes).toEqual([{ code: 1008, reason: "Authorization revoked" }]);

    resetUserHubForTests();
    await Promise.all([fanoutInstance.end(), removalInstance.end()]);
  });

  /**
   * The production deadlock (40P01, 49 occurrences): the fan-out runs under
   * `runFenced`, which holds the runtime row FOR SHARE, so its order is runtime
   * then task. `withRuntimeMcpMutationFence` holds the task row FOR UPDATE
   * across the whole tool body, and `add_worker` reaches `lockRuntimeCapacity`
   * from there — task then runtime. Two waiters, one cycle, and Postgres kills
   * the fan-out. The admission query only needs the membership row, so scoping
   * its lock to `OF members` takes it out of the cycle.
   */
  it("stays out of the task/runtime cycle the MCP mutation fence closes", async () => {
    resetUserHubForTests();
    const fixture = await seedProjectFixture(seeder);
    const taskId = await insertTaskWithBaselineState(seeder, fixture, { number: 6 });
    const membershipId = `member-${fixture.userId}`;
    await seeder.query(
      `INSERT INTO members (id, organization_id, user_id, role, created_at)
       VALUES ($1, $2, $3, 'member', now())`,
      [membershipId, fixture.accountId, fixture.userId],
    );
    const runtimeId = `runtime-${fixture.userId}`;
    await seeder.query(
      `INSERT INTO runtimes (id, assignee_user_id, account_id, name, api_key_hash, status)
       VALUES ($1, $2, $3, $1, 'hash', 'disconnected')`,
      [runtimeId, fixture.userId, fixture.accountId],
    );

    const fenceInstance = await env.session("mcp-mutation-fence");
    const fanoutInstance = await env.session("user-signal-fanout");
    const taskLocked = barrier();
    const runtimeShared = barrier();
    const fenceBlocked = barrier();
    const socket = new MockWebSocket();
    registerUserSubscriber(
      {
        membershipId,
        accountId: fixture.accountId,
        userId: fixture.userId,
      },
      asWs(socket),
    );
    const signal = {
      type: "taskCardChanged" as const,
      projectId: fixture.projectId,
      taskId,
      card: null,
    };

    // Task row first, then the runtime row — the MCP mutation fence's order.
    const fence = fenceInstance.db.transaction(async (tx) => {
      await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, taskId)).for("update");
      taskLocked.release();
      await runtimeShared.wait;
      await tx
        .select({ id: runtimes.id })
        .from(runtimes)
        .where(eq(runtimes.id, runtimeId))
        .for("update");
    });
    await taskLocked.wait;

    // Runtime row first, then admission — `SessionAuthority.runFenced`'s order.
    const publication = fanoutInstance.db.transaction(async (tx) => {
      await tx
        .select({ id: runtimes.id })
        .from(runtimes)
        .where(eq(runtimes.id, runtimeId))
        .for("share");
      runtimeShared.release();
      await fenceBlocked.wait;
      await publishUserSignalInTransaction(tx, fixture.accountId, signal);
    });

    await runtimeShared.wait;
    const blockers = await env.waitUntilBlocked(fenceInstance);
    expect(blockers).toContain(fanoutInstance.pid);
    fenceBlocked.release();

    // Neither side raises 40P01: the fan-out commits, releasing the fence.
    await publication;
    await fence;
    expect(socket.sentMessages).toEqual([JSON.stringify(signal)]);
    expect(socket.closes).toEqual([]);

    resetUserHubForTests();
    await Promise.all([fenceInstance.end(), fanoutInstance.end()]);
  });
  async function usageFixture() {
    resetUserHubForTests();
    const fixture = await seedProjectFixture(seeder);
    const ownerId = `owner-${fixture.userId}`;
    const ownerMembershipId = `member-${ownerId}`;
    const recipientMembershipId = `member-${fixture.userId}`;
    const runtimeId = `runtime-${fixture.userId}`;
    await seeder.query(`INSERT INTO users (id, name, email) VALUES ($1, $1, $2)`, [
      ownerId,
      `${ownerId}@example.com`,
    ]);
    await seeder.db.insert(members).values([
      {
        id: ownerMembershipId,
        organizationId: fixture.accountId,
        userId: ownerId,
        role: "member",
        createdAt: new Date(),
      },
      {
        id: recipientMembershipId,
        organizationId: fixture.accountId,
        userId: fixture.userId,
        role: "member",
        createdAt: new Date(),
      },
    ]);
    await seeder.db.insert(runtimes).values({
      id: runtimeId,
      accountId: fixture.accountId,
      assigneeUserId: ownerId,
      name: "Usage runtime",
      status: "connected",
      apiKeyHash: "unused",
    });
    const socket = new MockWebSocket();
    registerUserSubscriber(
      { membershipId: recipientMembershipId, accountId: fixture.accountId, userId: fixture.userId },
      asWs(socket),
    );
    const signal = {
      type: "runtimeUsageChanged" as const,
      runtimeId,
      adapter: "claude" as const,
      snapshot: {
        capturedAt: "2026-09-14T12:00:00Z",
        fiveHour: { utilizationPct: 42, resetsAt: null },
        sevenDay: null,
        sevenDaySonnet: null,
      },
    };
    return {
      ...fixture,
      ownerId,
      ownerMembershipId,
      recipientMembershipId,
      runtimeId,
      socket,
      signal,
    };
  }

  it("usage admission serializes with Dedicated runtime deletion", async () => {
    const fixture = await usageFixture();
    const fanout = await env.session("usage-send-first");
    const remover = await env.session("usage-owner-remove");
    const sent = barrier();
    const release = barrier();
    const publication = fanout.db.transaction(async (tx) => {
      await publishUserSignalInTransaction(tx, fixture.accountId, fixture.signal);
      sent.release();
      await release.wait;
    });
    await sent.wait;
    expect(fixture.socket.sentMessages).toEqual([JSON.stringify(fixture.signal)]);
    const removal = remover.db.transaction(async (tx) => {
      await tx.delete(runtimes).where(eq(runtimes.id, fixture.runtimeId));
      await tx.delete(members).where(eq(members.id, fixture.ownerMembershipId));
    });
    try {
      expect(await env.waitUntilBlocked(remover)).toContain(fanout.pid);
      expect(await settleState(removal)).toBe("pending");
    } finally {
      release.release();
      await Promise.all([publication, removal]);
    }
    await publishUserSignal(fanout.db, fixture.accountId, fixture.signal);
    expect(fixture.socket.sentMessages).toHaveLength(1);
    expect(fixture.socket.closes).toEqual([]);
    await Promise.all([fanout.end(), remover.end()]);
  });

  it("usage publication rechecks the runtime after candidate resolution and concurrent deletion", async () => {
    const fixture = await usageFixture();
    const fanout = await env.session("usage-send-second");
    const remover = await env.session("usage-remove-first");
    const locked = barrier();
    const release = barrier();
    const removal = remover.db.transaction(async (tx) => {
      await tx.delete(runtimes).where(eq(runtimes.id, fixture.runtimeId));
      await tx.delete(members).where(eq(members.id, fixture.ownerMembershipId));
      locked.release();
      await release.wait;
    });
    await locked.wait;
    // The uncommitted removal leaves the publisher's account lookup seeing the runtime.
    const publication = publishRuntimeUsage(fanout.db, fixture.signal);
    try {
      expect(await env.waitUntilBlocked(fanout)).toContain(remover.pid);
      expect(await settleState(publication)).toBe("pending");
    } finally {
      release.release();
      await Promise.all([removal, publication]);
    }
    expect(fixture.socket.sentMessages).toEqual([]);
    expect(fixture.socket.closes).toEqual([]);
    await Promise.all([fanout.end(), remover.end()]);
  });

  it("usage admission checks current account ownership and exact recipient membership", async () => {
    const fixture = await usageFixture();
    await seeder.db
      .update(runtimes)
      .set({ assigneeUserId: null })
      .where(eq(runtimes.id, fixture.runtimeId));
    await seeder.db.delete(members).where(eq(members.id, fixture.ownerMembershipId));
    await publishRuntimeUsage(seeder.db, fixture.signal);
    expect(fixture.socket.sentMessages).toHaveLength(1);
    const other = await seedProjectFixture(seeder);
    await seeder.db
      .update(runtimes)
      .set({ accountId: other.accountId })
      .where(eq(runtimes.id, fixture.runtimeId));
    await publishUserSignal(seeder.db, fixture.accountId, fixture.signal);
    expect(fixture.socket.sentMessages).toHaveLength(1);
    expect(fixture.socket.closes).toEqual([]);
    await seeder.db
      .update(runtimes)
      .set({ accountId: fixture.accountId })
      .where(eq(runtimes.id, fixture.runtimeId));
    await seeder.db.delete(members).where(eq(members.id, fixture.recipientMembershipId));
    await publishRuntimeUsage(seeder.db, fixture.signal);
    expect(fixture.socket.sentMessages).toHaveLength(1);
    expect(fixture.socket.closes).toEqual([{ code: 1008, reason: "Authorization revoked" }]);
  });
});
