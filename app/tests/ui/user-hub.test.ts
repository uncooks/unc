import {
  createPublicationBatch,
  discardPublicationBatch,
  finishPublicationBatch,
  preparePublicationBatch,
  runInPublicationBatch,
} from "@/server/replica/publication-batch";
import { browserPublications, installBrowserPublications } from "@/server/replica/browser";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { emitIntegrationChange } from "@/server/integrations/change-events";
import { publishProjectListChanged } from "@/server/engine/user-signals";
import { scaffoldTask } from "../helpers/fixtures";
import { createUserHub } from "@/server/ui/user-hub";
import { BrowserPublications, type BrowserMessage } from "@/server/replica/browser";
import { ReplicaTransport } from "@/server/replica/transport";
import { replicaPublicationRecoveries } from "@/server/db/schema";
import { replicaTestNetwork } from "../helpers/replica";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { WebSocket } from "ws";
import type { AppDb } from "@/server/db/client";
import { type UserSignal } from "@/lib/user-event-wire";
import { parseUserSignalJson } from "../helpers/user-signals";
import { setUserSignalFanoutAdmissionForTests } from "@/server/ui/membership-authority";
import {
  registerUserSubscriber as registerUserSubscriberWithIdentity,
  publishUserSignal,
  publishUserSignalToUser,
  listConnectedUserIds,
  listConnectedUserAccounts,
  broadcastNoticesToAllSockets,
  hasUserSubscribers,
  hasAnyUserSubscribers,
  invalidateUserSocketsForMembership,
  resetUserHubForTests,
} from "@/server/ui/user-hub";

// Mock WebSocket class for testing. The hub only uses `readyState` and `send`,
// so we stub just those. The real `ws.WebSocket` has ~37 properties we don't
// need; cross the gap with a single helper to keep the cast localised.
class MockWebSocket {
  readyState: number;
  sentMessages: string[] = [];
  closes: { code: number; reason: string }[] = [];

  constructor(readyState = 1) {
    this.readyState = readyState;
  }

  send(data: string): void {
    this.sentMessages.push(data);
  }

  close(code: number, reason: string): void {
    this.closes.push({ code, reason });
    this.readyState = 2;
  }
}

function asWs(m: MockWebSocket): WebSocket {
  // eslint-disable-next-line @typescript-eslint/no-restricted-types
  return m as unknown as WebSocket;
}

const admissionOnlyDb = {} as AppDb;

let subscriberSeq = 0;
function registerTestUserSubscriber(accountId: string, ws: WebSocket): () => void {
  subscriberSeq++;
  return registerUserSubscriberWithIdentity(
    {
      membershipId: `member-${accountId}-${String(subscriberSeq)}`,
      accountId,
      userId: `user-${String(subscriberSeq)}`,
    },
    ws,
  );
}

describe("user-hub", () => {
  beforeEach(() => {
    resetUserHubForTests();
    setUserSignalFanoutAdmissionForTests(() => true);
  });

  afterEach(() => {
    setUserSignalFanoutAdmissionForTests(undefined);
    resetUserHubForTests();
  });

  it("publishes account-safe credential hints only on commit and preserves deletion list frames", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { accountId, projectId } = await scaffoldTask(db);
      const same = new MockWebSocket(),
        other = new MockWebSocket(),
        revoked = new MockWebSocket();
      registerTestUserSubscriber(accountId, asWs(same));
      registerTestUserSubscriber("other", asWs(other));
      registerUserSubscriberWithIdentity(
        { membershipId: "revoked", userId: "former", accountId },
        asWs(revoked),
      );
      setUserSignalFanoutAdmissionForTests((identity) => identity.membershipId !== "revoked");
      const change = {
        accountId,
        integrationId: "public-id",
        provider: "git_pat",
        kind: "removed",
        lifecycleRevision: 5,
        accessRevision: 2,
      } as const;
      await expect(
        db.transaction(async (tx) => {
          await emitIntegrationChange(tx, change);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      await db.transaction(async (tx) => {
        await emitIntegrationChange(tx, change);
        expect(same.sentMessages).toEqual([]);
      });
      await publishProjectListChanged(db, accountId, projectId);
      expect(same.sentMessages.map(parseUserSignalJson)).toEqual([
        { type: "repositoryCoverageChanged", accountId, patId: change.integrationId },
        { type: "projectListChanged" },
        { type: "projectDeletionChanged", accountId, projectId },
      ]);
      expect(other.sentMessages).toEqual([]);
      expect(revoked.sentMessages).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still refreshes PAT grants when list replication fails after local delivery", async () => {
    const accountId = "acc-1";
    const projectId = "project-1";
    const ws = new MockWebSocket();
    registerTestUserSubscriber(accountId, asWs(ws));
    const publish = vi
      .spyOn(browserPublications(), "publish")
      .mockRejectedValueOnce(new Error("replica unavailable"));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await publishProjectListChanged(admissionOnlyDb, accountId, projectId);
      expect(ws.sentMessages.map(parseUserSignalJson)).toEqual([
        { type: "projectListChanged" },
        { type: "projectDeletionChanged", accountId, projectId },
      ]);
      expect(publish).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
      publish.mockRestore();
    }
  });

  it("registerUserSubscriber creates set on first call and returns unsubscribe", () => {
    const accountId = "acc-1";
    const ws = new MockWebSocket();

    const unsub1 = registerTestUserSubscriber(accountId, asWs(ws));
    expect(hasUserSubscribers(accountId)).toBe(true);

    unsub1();
    expect(hasUserSubscribers(accountId)).toBe(false);
  });

  it("registerUserSubscriber clears account entry when set becomes empty", () => {
    const accountId = "acc-1";
    const ws1 = new MockWebSocket();
    const ws2 = new MockWebSocket();

    const unsub1 = registerTestUserSubscriber(accountId, asWs(ws1));
    const unsub2 = registerTestUserSubscriber(accountId, asWs(ws2));
    expect(hasUserSubscribers(accountId)).toBe(true);

    unsub1();
    expect(hasUserSubscribers(accountId)).toBe(true);

    unsub2();
    expect(hasUserSubscribers(accountId)).toBe(false);
  });

  it("publishUserSignal sends to all OPEN sockets for the account", async () => {
    const accountId = "acc-1";
    const ws1 = new MockWebSocket(1); // OPEN
    const ws2 = new MockWebSocket(1); // OPEN

    registerTestUserSubscriber(accountId, asWs(ws1));
    registerTestUserSubscriber(accountId, asWs(ws2));

    const signal = { type: "taskChanged" as const, projectId: "p-1", taskId: "t-1" };
    await publishUserSignal(admissionOnlyDb, accountId, signal);

    const expected = JSON.stringify(signal);
    expect(ws1.sentMessages).toContain(expected);
    expect(ws2.sentMessages).toContain(expected);
  });

  it("sends an entity frame's agent patch unchanged to every socket", async () => {
    const accountId = "acc-1";
    const first = new MockWebSocket();
    const second = new MockWebSocket();
    registerUserSubscriberWithIdentity(
      { membershipId: "member-first", accountId, userId: "user-first" },
      asWs(first),
    );
    registerTestUserSubscriber(accountId, asWs(second));
    const signal: UserSignal = {
      type: "TaskEntityChanged",
      taskId: "t-1",
      projectId: "p-1",
      fromVersion: 3,
      toVersion: 4,
      entity: {},
      lazySlices: [],
      actions: [],
      agentPatch: {
        replace: false,
        agents: [],
        usage: [{ agentId: 1, main: null, subagent: null, context: null }],
      },
    };
    await publishUserSignal(admissionOnlyDb, accountId, signal);

    expect(first.sentMessages).toEqual([JSON.stringify(signal)]);
    expect(second.sentMessages).toEqual([JSON.stringify(signal)]);
  });

  it("broadcastNoticesToAllSockets reaches every OPEN socket once per account, without admission", () => {
    // Admission refuses everything: the broadcast must not consult it.
    setUserSignalFanoutAdmissionForTests(() => false);
    const a1 = new MockWebSocket(1);
    const a2 = new MockWebSocket(1);
    const b1 = new MockWebSocket(1);
    const closing = new MockWebSocket(2);
    const throwing = new MockWebSocket(1);
    throwing.send = () => {
      throw new Error("socket gone");
    };
    registerTestUserSubscriber("acc-a", asWs(throwing));
    registerTestUserSubscriber("acc-a", asWs(a1));
    registerTestUserSubscriber("acc-a", asWs(a2));
    registerTestUserSubscriber("acc-b", asWs(b1));
    registerTestUserSubscriber("acc-b", asWs(closing));

    const issuedAt = new Date("2026-03-01T12:00:00.000Z");
    broadcastNoticesToAllSockets(
      (accountId) => [
        {
          key: `serverRestarting:${accountId}:restart`,
          kind: "serverRestarting",
          level: "info",
          message: "Restarting.",
          fingerprint: "restart",
          dismissible: false,
        },
      ],
      issuedAt,
    );

    const frameFor = (accountId: string) =>
      JSON.stringify({
        type: "noticesChanged",
        accountId,
        issuedAt,
        notices: [
          {
            key: `serverRestarting:${accountId}:restart`,
            kind: "serverRestarting",
            level: "info",
            message: "Restarting.",
            fingerprint: "restart",
            dismissible: false,
          },
        ],
      });
    expect(a1.sentMessages).toEqual([frameFor("acc-a")]);
    expect(a2.sentMessages).toEqual([frameFor("acc-a")]);
    expect(b1.sentMessages).toEqual([frameFor("acc-b")]);
    expect(closing.sentMessages).toHaveLength(0);
  });

  it("listConnectedUserAccounts dedupes users per account and skips non-OPEN sockets", () => {
    const user = (accountId: string, userId: string, ws: MockWebSocket) =>
      registerUserSubscriberWithIdentity(
        { membershipId: `m-${accountId}-${userId}`, accountId, userId },
        asWs(ws),
      );
    user("acc-a", "u1", new MockWebSocket(1));
    user("acc-a", "u1", new MockWebSocket(1));
    user("acc-b", "u1", new MockWebSocket(1));
    user("acc-b", "u2", new MockWebSocket(2));

    expect(listConnectedUserAccounts()).toEqual([
      { accountId: "acc-a", userId: "u1" },
      { accountId: "acc-b", userId: "u1" },
    ]);
  });

  it("publishUserSignal skips non-OPEN sockets", async () => {
    const accountId = "acc-1";
    const wsOpen = new MockWebSocket(1); // OPEN
    const wsClosed = new MockWebSocket(0); // CONNECTING
    const wsClosing = new MockWebSocket(2); // CLOSING

    registerTestUserSubscriber(accountId, asWs(wsOpen));
    registerTestUserSubscriber(accountId, asWs(wsClosed));
    registerTestUserSubscriber(accountId, asWs(wsClosing));

    const signal = { type: "taskChanged" as const, projectId: "p-1", taskId: "t-1" };
    await publishUserSignal(admissionOnlyDb, accountId, signal);

    const expected = JSON.stringify(signal);
    expect(wsOpen.sentMessages).toContain(expected);
    expect(wsClosed.sentMessages).toHaveLength(0);
    expect(wsClosing.sentMessages).toHaveLength(0);
  });

  it("publishUserSignal catches and handles send errors", async () => {
    const accountId = "acc-1";
    const wsError = new MockWebSocket(1);
    wsError.send = () => {
      throw new Error("send failed");
    };
    const wsOk = new MockWebSocket(1);

    registerTestUserSubscriber(accountId, asWs(wsError));
    registerTestUserSubscriber(accountId, asWs(wsOk));

    const signal = { type: "taskChanged" as const, projectId: "p-1", taskId: "t-1" };
    await publishUserSignal(admissionOnlyDb, accountId, signal); // should not throw

    const expected = JSON.stringify(signal);
    expect(wsOk.sentMessages).toContain(expected);
  });

  it("publishUserSignal returns early if no subscribers for account", async () => {
    const signal = { type: "taskChanged" as const, projectId: "p-1", taskId: "t-1" };
    await publishUserSignal(admissionOnlyDb, "no-such-account", signal); // should not throw
  });

  it("account isolation: publish to account A does NOT touch account B", async () => {
    const accA = "acc-a";
    const accB = "acc-b";
    const wsA = new MockWebSocket(1);
    const wsB = new MockWebSocket(1);

    registerTestUserSubscriber(accA, asWs(wsA));
    registerTestUserSubscriber(accB, asWs(wsB));

    const signal = { type: "taskChanged" as const, projectId: "p-1", taskId: "t-1" };
    await publishUserSignal(admissionOnlyDb, accA, signal);

    const expected = JSON.stringify(signal);
    expect(wsA.sentMessages).toContain(expected);
    expect(wsB.sentMessages).toHaveLength(0);
  });

  it("hasUserSubscribers returns true only for accounts with sockets", () => {
    const accA = "acc-a";
    const accB = "acc-b";
    const ws = new MockWebSocket(1);

    expect(hasUserSubscribers(accA)).toBe(false);
    registerTestUserSubscriber(accA, asWs(ws));
    expect(hasUserSubscribers(accA)).toBe(true);
    expect(hasUserSubscribers(accB)).toBe(false);
  });

  it("hasAnyUserSubscribers returns true if any account has sockets", () => {
    expect(hasAnyUserSubscribers()).toBe(false);

    const ws = new MockWebSocket(1);
    registerTestUserSubscriber("acc-1", asWs(ws));
    expect(hasAnyUserSubscribers()).toBe(true);

    const unsub = registerTestUserSubscriber("acc-2", asWs(new MockWebSocket(1)));
    expect(hasAnyUserSubscribers()).toBe(true);

    unsub();
    expect(hasAnyUserSubscribers()).toBe(true);

    registerTestUserSubscriber("acc-1", asWs(new MockWebSocket(1))); // acc-1 now has 2
  });

  it("resetUserHubForTests clears all accounts", () => {
    const ws1 = new MockWebSocket(1);
    const ws2 = new MockWebSocket(1);

    registerTestUserSubscriber("acc-1", asWs(ws1));
    registerTestUserSubscriber("acc-2", asWs(ws2));

    expect(hasAnyUserSubscribers()).toBe(true);
    resetUserHubForTests();
    expect(hasAnyUserSubscribers()).toBe(false);
    expect(hasUserSubscribers("acc-1")).toBe(false);
    expect(hasUserSubscribers("acc-2")).toBe(false);
  });

  it("closes only the socket bound to the invalidated membership", async () => {
    const removed = new MockWebSocket();
    const current = new MockWebSocket();
    const removedIdentity = {
      membershipId: "member-removed",
      accountId: "acc-1",
      userId: "user-removed",
    };
    registerUserSubscriberWithIdentity(removedIdentity, asWs(removed));
    registerUserSubscriberWithIdentity(
      { membershipId: "member-current", accountId: "acc-1", userId: "user-current" },
      asWs(current),
    );

    invalidateUserSocketsForMembership(removedIdentity);
    await publishUserSignal(admissionOnlyDb, "acc-1", { type: "projectListChanged" });

    expect(removed.closes).toEqual([{ code: 1008, reason: "Authorization revoked" }]);
    expect(removed.sentMessages).toEqual([]);
    expect(current.closes).toEqual([]);
    expect(current.sentMessages).toEqual([JSON.stringify({ type: "projectListChanged" })]);
  });

  it("routes every signal kind through the centralized membership fence", async () => {
    const ws = new MockWebSocket();
    registerTestUserSubscriber("acc-1", asWs(ws));
    const admitted: { kind: string; projectId?: string; taskId?: string }[] = [];
    setUserSignalFanoutAdmissionForTests((_identity, scope) => {
      admitted.push(scope);
      return true;
    });
    const signals: UserSignal[] = [
      { type: "projectListChanged" },
      { type: "runtimeChanged" },
      { type: "documentChanged", projectId: "p-1" },
      { type: "projectMemoryChanged", projectId: "p-1" },
      { type: "taskListChanged", projectId: "p-1" },
      { type: "workflowChanged", projectId: "p-1" },
      { type: "loopChanged", projectId: "p-1" },
      { type: "taskChanged", projectId: "p-1", taskId: "t-1" },
      { type: "todoChanged", projectId: "p-1", taskId: "t-1" },
      { type: "agentChanged", projectId: "p-1", taskId: "t-1" },
      { type: "planChanged", projectId: "p-1", taskId: "t-1" },
      { type: "userQuestionChanged", projectId: "p-1", taskId: "t-1" },
      { type: "taskCardChanged", projectId: "p-1", taskId: "t-1", card: null },
    ];

    for (const signal of signals) {
      await publishUserSignal(admissionOnlyDb, "acc-1", signal);
    }

    expect(admitted).toEqual([
      { kind: "account" },
      { kind: "account" },
      ...Array.from({ length: 5 }, () => ({ kind: "project", projectId: "p-1" })),
      ...Array.from({ length: 6 }, () => ({ kind: "task", projectId: "p-1", taskId: "t-1" })),
    ]);
    expect(ws.sentMessages).toHaveLength(signals.length);
  });

  /**
   * Per-user targeting, used by the global-notice push. A notice payload is
   * built for ONE viewer — it names the people they collide with — so an
   * account-wide broadcast would hand every member another member's text.
   */
  describe("publishUserSignalToUser", () => {
    const noticesSignal: UserSignal = {
      type: "noticesChanged",
      accountId: "acc-1",
      issuedAt: new Date("2026-03-01T00:00:00Z"),
      notices: [],
    };

    it("reaches every tab of the target user and nobody else", async () => {
      const tabOne = new MockWebSocket();
      const tabTwo = new MockWebSocket();
      const otherMember = new MockWebSocket();
      const otherAccount = new MockWebSocket();

      // Two sockets for one user: the unit is the user, not the socket, so a
      // dismissal in one tab has to clear the bar in the other.
      registerUserSubscriberWithIdentity(
        { membershipId: "m-1", accountId: "acc-1", userId: "user-target" },
        asWs(tabOne),
      );
      registerUserSubscriberWithIdentity(
        { membershipId: "m-1", accountId: "acc-1", userId: "user-target" },
        asWs(tabTwo),
      );
      registerUserSubscriberWithIdentity(
        { membershipId: "m-2", accountId: "acc-1", userId: "user-other" },
        asWs(otherMember),
      );
      registerUserSubscriberWithIdentity(
        { membershipId: "m-3", accountId: "acc-2", userId: "user-elsewhere" },
        asWs(otherAccount),
      );

      await publishUserSignalToUser(admissionOnlyDb, "acc-1", "user-target", noticesSignal);

      const text = JSON.stringify(noticesSignal);
      expect(tabOne.sentMessages).toEqual([text]);
      expect(tabTwo.sentMessages).toEqual([text]);
      expect(otherMember.sentMessages).toEqual([]);
      expect(otherAccount.sentMessages).toEqual([]);
    });

    it("does not close the sockets it skips", async () => {
      // The filter narrows who is CONSIDERED; it must not look like a failed
      // admission check, which closes 1008.
      const target = new MockWebSocket();
      const bystander = new MockWebSocket();
      registerUserSubscriberWithIdentity(
        { membershipId: "m-1", accountId: "acc-1", userId: "user-target" },
        asWs(target),
      );
      registerUserSubscriberWithIdentity(
        { membershipId: "m-2", accountId: "acc-1", userId: "user-other" },
        asWs(bystander),
      );

      await publishUserSignalToUser(admissionOnlyDb, "acc-1", "user-target", noticesSignal);

      expect(bystander.closes).toEqual([]);
      expect(target.closes).toEqual([]);
    });

    it("still broadcasts account-wide when no recipient is named", async () => {
      const a = new MockWebSocket();
      const b = new MockWebSocket();
      registerTestUserSubscriber("acc-1", asWs(a));
      registerTestUserSubscriber("acc-1", asWs(b));

      await publishUserSignal(admissionOnlyDb, "acc-1", { type: "projectListChanged" });

      expect(a.sentMessages).toHaveLength(1);
      expect(b.sentMessages).toHaveLength(1);
    });
  });

  describe("listConnectedUserIds", () => {
    it("dedupes a user with several tabs", () => {
      // The publisher recomputes notices per id, so a three-tab user must not
      // cost three passes.
      for (const membershipId of ["m-1", "m-2", "m-3"]) {
        registerUserSubscriberWithIdentity(
          { membershipId, accountId: "acc-1", userId: "user-target" },
          asWs(new MockWebSocket()),
        );
      }
      registerUserSubscriberWithIdentity(
        { membershipId: "m-4", accountId: "acc-1", userId: "user-other" },
        asWs(new MockWebSocket()),
      );

      expect(listConnectedUserIds("acc-1").sort()).toEqual(["user-other", "user-target"]);
      expect(listConnectedUserIds("acc-empty")).toEqual([]);
    });

    it("ignores sockets that are not OPEN", () => {
      registerUserSubscriberWithIdentity(
        { membershipId: "m-1", accountId: "acc-1", userId: "user-closing" },
        asWs(new MockWebSocket(2)),
      );
      expect(listConnectedUserIds("acc-1")).toEqual([]);
    });
  });
});

describe("replicated user publications", () => {
  async function replicas() {
    const { db, pglite } = await createTestDatabase();
    const network = replicaTestNetwork();
    const endpointA = network.endpoint();
    const endpointB = network.endpoint();
    const a = new ReplicaTransport(endpointA.io);
    const b = new ReplicaTransport(endpointB.io);
    const hubA = createUserHub(() => portA);
    const hubB = createUserHub(() => portB);
    const deliver = (hub: ReturnType<typeof createUserHub>) => async (message: BrowserMessage) => {
      if (message.type === "user")
        await hub.publishUserSignalLocal(db, message.accountId, message.signal, message.recipient);
    };
    const deliverB = vi.fn(deliver(hubB));
    const reconnectB = vi.fn(hubB.reconnectUserSockets);
    const portA: BrowserPublications = new BrowserPublications(db, a, {
      deliver: deliver(hubA),
      pty: () => undefined,
      reconnect: hubA.reconnectUserSockets,
      localPtyViewers: () => [],
    });
    const portB: BrowserPublications = new BrowserPublications(db, b, {
      deliver: deliverB,
      pty: () => undefined,
      reconnect: reconnectB,
      localPtyViewers: () => [],
    });
    await a.start();
    await b.start();
    await portA.start();
    await portB.start();
    return {
      db,
      a,
      b,
      endpointA,
      endpointB,
      portA,
      portB,
      hubA,
      hubB,
      deliverB,
      reconnectB,
      async close() {
        await portA.close();
        await portB.close();
        await a.close();
        await b.close();
        await destroyTestDatabase(pglite);
      },
    };
  }

  beforeEach(() => {
    setUserSignalFanoutAdmissionForTests((identity) => identity.userId !== "revoked");
  });
  afterEach(() => {
    setUserSignalFanoutAdmissionForTests(undefined);
  });

  const identity = (userId: string) => ({ accountId: "account", membershipId: userId, userId });

  it("delivers once to local and remote recipients, with destination authorization", async () => {
    const r = await replicas();
    try {
      const local = new MockWebSocket(),
        remote = new MockWebSocket(),
        unrelated = new MockWebSocket(),
        revoked = new MockWebSocket();
      r.hubA.registerUserSubscriber(identity("viewer"), asWs(local));
      r.hubB.registerUserSubscriber(identity("viewer"), asWs(remote));
      r.hubB.registerUserSubscriber(identity("other"), asWs(unrelated));
      r.hubB.registerUserSubscriber(identity("revoked"), asWs(revoked));
      await r.hubA.publishUserSignalToUser(r.db, "account", "viewer", { type: "runtimeChanged" });
      await vi.waitFor(() => {
        expect(remote.sentMessages).toHaveLength(1);
      });
      expect(local.sentMessages).toHaveLength(1);
      expect(unrelated.sentMessages).toHaveLength(0);
      await r.hubA.publishUserSignalToUser(r.db, "account", "revoked", { type: "runtimeChanged" });
      await vi.waitFor(() => {
        expect(revoked.closes).toEqual([{ code: 1008, reason: "Authorization revoked" }]);
      });
      expect(revoked.sentMessages).toHaveLength(0);
      expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it("publishes with no local subscribers and waits for commit, discarding rollbacks", async () => {
    const r = await replicas();
    try {
      const remote = new MockWebSocket();
      r.hubB.registerUserSubscriber(identity("viewer"), asWs(remote));
      expect(r.hubA.hasAnyUserSubscribers()).toBe(true);
      await expect(
        r.db.transaction(async (tx) => {
          await r.hubA.publishUserSignalInTransaction(tx, "account", { type: "runtimeChanged" });
          expect(remote.sentMessages).toHaveLength(0);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(remote.sentMessages).toHaveLength(0);
      await r.db.transaction(async (tx) => {
        await r.hubA.publishUserSignalInTransaction(tx, "account", { type: "runtimeChanged" });
        expect(remote.sentMessages).toHaveLength(0);
      });
      await vi.waitFor(() => {
        expect(remote.sentMessages).toHaveLength(1);
      });
    } finally {
      await r.close();
    }
  });

  it("forces browser resync after subscriber recovery without a later mutation", async () => {
    const r = await replicas();
    try {
      const remote = new MockWebSocket();
      r.hubB.registerUserSubscriber(identity("viewer"), asWs(remote));
      await r.endpointB.disconnect();
      await r.hubA.publishUserSignal(r.db, "account", { type: "runtimeChanged" });
      expect(remote.sentMessages).toHaveLength(0);
      expect(remote.readyState).toBe(1);
      r.endpointB.reconnect();
      await vi.waitFor(() => {
        expect(remote.closes[0]?.code).toBe(1012);
      });
    } finally {
      await r.close();
    }
  });

  it("recovers a failed receiver delivery with healthy Redis and no later mutation", async () => {
    const r = await replicas();
    try {
      const remote = new MockWebSocket();
      r.hubB.registerUserSubscriber(identity("viewer"), asWs(remote));
      r.deliverB.mockRejectedValueOnce(new Error("PostgreSQL connection interrupted"));
      await r.hubA.publishUserSignal(r.db, "account", { type: "runtimeChanged" });
      await vi.waitFor(() => {
        expect(remote.closes[0]?.code).toBe(1012);
      });
      expect(remote.sentMessages).toHaveLength(0);
      expect(r.a.isReady).toBe(true);
      expect(r.b.isReady).toBe(true);
      expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(0);
      expect(r.reconnectB).toHaveBeenCalledOnce();
    } finally {
      await r.close();
    }
  });

  it("coalesces receiver delivery failures and reconnects sockets opened after the first loss", async () => {
    const r = await replicas();
    vi.useFakeTimers();
    try {
      const first = new MockWebSocket();
      r.hubB.registerUserSubscriber(identity("viewer"), asWs(first));
      r.deliverB.mockRejectedValue(new Error("PostgreSQL connection interrupted"));
      // The committed publication has already reached Redis; delivery alone fails on B.
      const message = { type: "user", accountId: "account", signal: { type: "runtimeChanged" } };
      await r.a.broadcast("browser", message);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.closes[0]?.code).toBe(1012);
      const reconnected = new MockWebSocket();
      r.hubB.registerUserSubscriber(identity("viewer"), asWs(reconnected));
      await r.a.broadcast("browser", message);
      await r.a.broadcast("browser", message);
      await vi.advanceTimersByTimeAsync(1999);
      expect(r.reconnectB).toHaveBeenCalledOnce();
      expect(reconnected.readyState).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(r.reconnectB).toHaveBeenCalledTimes(2);
      expect(reconnected.closes[0]?.code).toBe(1012);
    } finally {
      vi.useRealTimers();
      await r.close();
    }
  });

  it("recovers publisher failures from durable markers after the publisher exits", async () => {
    const r = await replicas();
    try {
      const remote = new MockWebSocket();
      r.hubB.registerUserSubscriber(identity("viewer"), asWs(remote));
      await r.endpointA.disconnect();
      await r.hubA.publishUserSignal(r.db, "account", { type: "runtimeChanged" });
      expect(remote.sentMessages).toHaveLength(0);
      const rows = await r.db.select().from(replicaPublicationRecoveries);
      expect(rows).toHaveLength(1);
      await r.portA.close();
      await r.a.close();
      await r.db.update(replicaPublicationRecoveries).set({ deadline: new Date(0) });
      await r.portB.recover();
      expect(remote.closes[0]?.code).toBe(1012);
      expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(0);
    } finally {
      await r.close();
    }
  });
  it("shares one committed marker across a publication batch and keeps any failure sticky", async () => {
    const r = await replicas();
    const batch = createPublicationBatch();
    try {
      await runInPublicationBatch(batch, async () => {
        await r.portA.publish(r.db, { type: "notices" });
        expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
        await r.endpointA.disconnect();
        await r.portA.publish(r.db, { type: "notices" });
        r.endpointA.reconnect();
        await r.portA.publish(r.db, { type: "notices" });
        expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
      });
      await finishPublicationBatch(r.db, batch);
      expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
      expect(batch.failed).toBe(true);
    } finally {
      await r.close();
    }
  });

  it("prepares one root marker, discards rollback and never retries committed publication failure", async () => {
    const r = await replicas();
    const previous = browserPublications();
    installBrowserPublications(r.portA);
    try {
      await expect(
        r.db.transaction(async (tx) => {
          await r.portA.publishInTransaction(tx, { type: "notices" });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(0);
      let count = 0;
      await r.db.transaction(async (tx) => {
        await r.portA.publishInTransaction(tx, { type: "notices" });
        await r.portA.publishInTransaction(tx, { type: "notices" });
        collectPostcommitPublication(tx, "zz-failure", async (db) => {
          count = (await db.select().from(replicaPublicationRecoveries)).length;
          throw new Error("committed callback failed");
        });
      });
      expect(count).toBe(1);
      expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(1);
    } finally {
      installBrowserPublications(previous);
      await r.close();
    }
  });

  it("refreshes with a new id after sweep selection and isolates sealed detached publications", async () => {
    const r = await replicas();
    const batch = createPublicationBatch();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now");
    try {
      await runInPublicationBatch(batch, () => r.portA.publish(r.db, { type: "notices" }));
      const old = batch.markerIds[0];
      clock.mockReturnValue(now + 11_000);
      await r.db.update(replicaPublicationRecoveries).set({ deadline: new Date(0) });
      const broadcast = r.b.broadcast.bind(r.b);
      vi.spyOn(r.b, "broadcast").mockImplementation(async (...args) => {
        if (args[0] === "browser-recovery") {
          await runInPublicationBatch(batch, () => r.portA.publish(r.db, { type: "notices" }));
        }
        return broadcast(...args);
      });
      await r.portB.recover();
      const refreshed = await r.db.select().from(replicaPublicationRecoveries);
      expect(refreshed).toHaveLength(1);
      expect(refreshed[0]?.id).not.toBe(old);
      await finishPublicationBatch(r.db, batch);
      expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(0);
      await runInPublicationBatch(batch, () => r.portA.publish(r.db, { type: "notices" }));
      expect(batch.markerIds).toHaveLength(2);
      expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(0);
    } finally {
      clock.mockRestore();
      await r.close();
    }
  });

  it("rolls back a prepared marker with its transaction", async () => {
    const r = await replicas();
    const batch = createPublicationBatch();
    try {
      await expect(
        r.db.transaction(async (tx) => {
          await preparePublicationBatch(tx, batch);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      discardPublicationBatch(batch);
      expect(await r.db.select().from(replicaPublicationRecoveries)).toHaveLength(0);
    } finally {
      await r.close();
    }
  });
});
