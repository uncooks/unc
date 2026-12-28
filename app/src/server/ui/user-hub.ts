import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { withPublicationBatch } from "@/server/replica/publication-batch";
import { browserPublications, type BrowserPublicationPort } from "@/server/replica/browser";
import { WebSocket } from "ws";
import type { Notice } from "@/lib/notices";
import type { UserSignal } from "@/lib/user-event-wire";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  runAuthorizedUserSignalFanout,
  runAuthorizedRuntimeUsageFanout,
  runAuthorizedUserSignalFanoutInTransaction,
  type SocketMembershipIdentity,
  type UserSignalFanoutCandidate,
  type UserSignalScope,
} from "@/server/ui/membership-authority";

export function createUserHub(replication: () => BrowserPublicationPort = browserPublications) {
  interface UserSubscriber {
    ws: WebSocket;
    identity: SocketMembershipIdentity;
  }

  const socketsByAccountId = new Map<string, Map<WebSocket, UserSubscriber>>();

  /** Register a user-level subscriber keyed by accountId; returns unsubscribe cleanup. */
  function registerUserSubscriber(identity: SocketMembershipIdentity, ws: WebSocket): () => void {
    const accountId = identity.accountId;
    let set = socketsByAccountId.get(accountId);
    if (!set) {
      set = new Map();
      socketsByAccountId.set(accountId, set);
    }
    set.set(ws, { ws, identity });
    return () => {
      const s = socketsByAccountId.get(accountId);
      if (!s) return;
      s.delete(ws);
      if (s.size === 0) socketsByAccountId.delete(accountId);
    };
  }

  function scopeForSignal(signal: UserSignal): UserSignalScope {
    switch (signal.type) {
      case "runtimeUsageChanged":
        return { kind: "runtime", runtimeId: signal.runtimeId };
      case "repositoryCoverageChanged":
      case "projectDeletionChanged":
      case "projectListChanged":
      case "runtimeChanged":
      // Account-scoped for admission (membership in the org gates the send); the
      // per-USER narrowing is `recipientUserId` on the publish call, since a
      // notice payload is built for one viewer.
      case "noticesChanged":
      case "notificationsChanged":
        return { kind: "account" };
      case "documentChanged":
      case "projectMemoryChanged":
      case "taskListChanged":
      case "workflowChanged":
      case "roleChanged":
      case "taskLabelChanged":
      case "loopChanged":
      case "promptRuleChanged":
      case "projectModelChanged":
      case "projectChanged":
        return { kind: "project", projectId: signal.projectId };
      case "memoryChanged":
      case "taskChanged":
      case "todoChanged":
      case "agentChanged":
      case "planChanged":
      case "userQuestionChanged":
      case "taskCardChanged":
      case "TaskEntityChanged":
        return { kind: "task", projectId: signal.projectId, taskId: signal.taskId };
    }
  }

  function closeRevoked(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.close(1008, "Authorization revoked");
    } catch (error) {
      console.error("[ws-user] Error closing revoked subscriber:", error);
    }
  }

  async function publishUserSignalWithAdmission(
    accountId: string,
    signal: UserSignal,
    admission: (
      scope: UserSignalScope,
      candidates: readonly UserSignalFanoutCandidate[],
    ) => Promise<void>,
    recipientUserId?: string,
  ): Promise<void> {
    const set = socketsByAccountId.get(accountId);
    if (!set || set.size === 0) return;
    const text = JSON.stringify(signal);
    const candidates: UserSignalFanoutCandidate[] = [];
    for (const subscriber of set.values()) {
      const { ws, identity } = subscriber;
      if (ws.readyState !== WebSocket.OPEN) continue;
      // Narrowing only: a skipped subscriber is never added as a candidate, so it
      // is never `reject()`ed either and cannot be spuriously closed 1008.
      // Admission below is unchanged — membership still gates every send.
      if (recipientUserId !== undefined && identity.userId !== recipientUserId) continue;
      candidates.push({
        identity,
        send: () => {
          if (set.get(ws) !== subscriber || ws.readyState !== WebSocket.OPEN) return;
          try {
            ws.send(text);
          } catch (err) {
            console.error("[ws-user] Error sending signal to subscriber:", err);
          }
        },
        reject: () => {
          if (set.get(ws) === subscriber) closeRevoked(ws);
        },
      });
    }
    await admission(scopeForSignal(signal), candidates);
  }

  /** Broadcast a user signal after checking every subscriber at the send boundary. */
  async function publishUserSignalLocal(
    db: AppDb,
    accountId: string,
    signal: UserSignal,
    recipientUserId?: string,
  ): Promise<void> {
    await publishUserSignalWithAdmission(
      accountId,
      signal,
      (scope, candidates) => runAuthorizedUserSignalFanout(db, accountId, scope, candidates),
      recipientUserId,
    );
  }
  async function publishUserSignal(
    db: AppDb,
    accountId: string,
    signal: UserSignal,
  ): Promise<void> {
    await publishUserSignalLocal(db, accountId, signal);
    await replication().publish(db, { type: "user", accountId, signal });
  }

  /** One local authorization transaction; each receiving replica still admits independently. */
  async function publishRuntimeUsageSignal(
    db: AppDb,
    signal: Extract<UserSignal, { type: "runtimeUsageChanged" }>,
  ): Promise<void> {
    const candidates: UserSignalFanoutCandidate[] = [];
    for (const accountId of socketsByAccountId.keys()) {
      await publishUserSignalWithAdmission(accountId, signal, (_scope, accountCandidates) => {
        candidates.push(...accountCandidates);
        return Promise.resolve();
      });
    }
    const accountIds = await runAuthorizedRuntimeUsageFanout(db, signal.runtimeId, candidates);
    await withPublicationBatch(db, async () => {
      for (const accountId of accountIds) {
        await replication().publish(db, { type: "user", accountId, signal });
      }
    });
  }

  /**
   * Send a signal to ONE user's sockets within an account — every tab they have
   * open, not one socket.
   *
   * For payloads built per viewer (notices), where an account-wide broadcast would
   * hand one member another member's data. Admission is the same as the broadcast
   * path: the recipient still has to pass the membership check.
   */
  async function publishUserSignalToUser(
    db: AppDb,
    accountId: string,
    userId: string,
    signal: UserSignal,
  ): Promise<void> {
    await publishUserSignalWithAdmission(
      accountId,
      signal,
      (scope, candidates) => runAuthorizedUserSignalFanout(db, accountId, scope, candidates),
      userId,
    );
    await replication().publish(db, { type: "user", accountId, recipient: userId, signal });
  }

  /**
   * Distinct user ids with at least one open socket on this account, in this
   * process. Deduped: subscribers are keyed by socket, so a three-tab user appears
   * three times and a naive walk would recompute their payload three times.
   */
  function listConnectedUserIds(accountId: string): string[] {
    const set = socketsByAccountId.get(accountId);
    if (!set || set.size === 0) return [];
    const ids = new Set<string>();
    for (const { ws, identity } of set.values()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      ids.add(identity.userId);
    }
    return [...ids];
  }

  /**
   * Distinct (account, user) pairs with at least one open socket in this process,
   * across every account. The full-set notice publisher walks these.
   */
  function listConnectedUserAccounts(): { accountId: string; userId: string }[] {
    const pairs: { accountId: string; userId: string }[] = [];
    for (const accountId of socketsByAccountId.keys()) {
      for (const userId of listConnectedUserIds(accountId)) pairs.push({ accountId, userId });
    }
    return pairs;
  }

  /**
   * Send a `noticesChanged` frame to every OPEN socket, once per account it is
   * registered under, synchronously and with no DB work. This is the shutdown
   * path: it has to land before the sockets close, so it cannot wait on the pool.
   *
   * It skips membership admission. That is safe only because `build` returns
   * instance-wide notices that carry no account data. A revoked socket is closed
   * by the invalidation poll within 250ms anyway. Anything account-derived goes
   * through `publishUserSignalToUser`.
   *
   * The frame REPLACES the client's set, so account notices drop from the bar
   * until the next full push or reconnect.
   */
  function broadcastNoticesToAllSockets(
    build: (accountId: string) => Notice[],
    issuedAt: Date,
  ): void {
    for (const [accountId, subscribers] of socketsByAccountId) {
      const signal: UserSignal = {
        type: "noticesChanged",
        accountId,
        issuedAt,
        notices: build(accountId),
      };
      const text = JSON.stringify(signal);
      for (const { ws } of subscribers.values()) {
        if (ws.readyState !== WebSocket.OPEN) continue;
        try {
          ws.send(text);
        } catch (err) {
          console.error("[ws-user] Error broadcasting notices to subscriber:", err);
        }
      }
    }
  }

  /**
   * Tell the former members still connected under a deleted account that their
   * organization list changed. The account and its memberships are gone, so
   * admission would reject every socket; `projectListChanged` carries no
   * account data, and the invalidation poll closes these sockets right after.
   */
  function notifyFormerMembersLocal(accountId: string, userIds: readonly string[]): void {
    const set = socketsByAccountId.get(accountId);
    if (!set || set.size === 0) return;
    const audience = new Set(userIds);
    const text = JSON.stringify({ type: "projectListChanged" } satisfies UserSignal);
    for (const { ws, identity } of set.values()) {
      if (ws.readyState !== WebSocket.OPEN || !audience.has(identity.userId)) continue;
      try {
        ws.send(text);
      } catch (err) {
        console.error("[ws-user] Error notifying former member:", err);
      }
    }
  }

  async function notifyFormerMembers(
    db: AppDb,
    accountId: string,
    userIds: readonly string[],
  ): Promise<void> {
    if (userIds.length === 0) return;
    notifyFormerMembersLocal(accountId, userIds);
    await replication().publish(db, { type: "former-members", accountId, userIds: [...userIds] });
  }

  async function publishUserSignalInTransaction(
    tx: AppDbOrTx,
    accountId: string,
    signal: UserSignal,
  ): Promise<void> {
    await publishUserSignalWithAdmission(accountId, signal, (scope, candidates) =>
      runAuthorizedUserSignalFanoutInTransaction(tx, accountId, scope, candidates),
    );
    await replication().publishInTransaction(tx, { type: "user", accountId, signal });
  }

  function hasUserSubscribers(accountId: string): boolean {
    const set = socketsByAccountId.get(accountId);
    return replication().enabled || (set?.size ?? 0) > 0;
  }

  function hasAnyUserSubscribers(): boolean {
    return replication().enabled || socketsByAccountId.size > 0;
  }

  function activeUserSocketMemberships(): SocketMembershipIdentity[] {
    const identities = new Map<string, SocketMembershipIdentity>();
    for (const subscribers of socketsByAccountId.values()) {
      for (const { identity } of subscribers.values()) {
        identities.set(identity.membershipId, identity);
      }
    }
    return [...identities.values()];
  }

  function invalidateUserSocketsForMembership(identity: SocketMembershipIdentity): void {
    const subscribers = socketsByAccountId.get(identity.accountId);
    if (!subscribers) return;
    for (const subscriber of subscribers.values()) {
      if (
        subscriber.identity.membershipId === identity.membershipId &&
        subscriber.identity.userId === identity.userId &&
        subscriber.ws.readyState === WebSocket.OPEN
      ) {
        try {
          subscriber.ws.close(1008, "Authorization revoked");
        } catch (error) {
          console.error("[ws-user] Error closing revoked subscriber:", error);
        }
      }
    }
  }

  /** Test hook: clear subscriber map. */
  function resetUserHubForTests(): void {
    socketsByAccountId.clear();
  }

  /** Ordered behind prior writes on each authenticated browser stream. */
  function checkpointUserSocketsForE2e(accountId: string, userId: string, id: string): number {
    if (!e2eFixturesEnabled()) throw new Error("E2E only");
    let sent = 0;
    for (const subscribers of socketsByAccountId.values()) {
      for (const { ws, identity } of subscribers.values()) {
        if (
          identity.accountId === accountId &&
          identity.userId === userId &&
          ws.readyState === WebSocket.OPEN
        ) {
          ws.send(JSON.stringify({ type: "unc-test-checkpoint", id }));
          sent++;
        }
      }
    }
    return sent;
  }

  function reconnectUserSockets(): void {
    for (const subscribers of socketsByAccountId.values()) {
      for (const { ws } of subscribers.values()) {
        if (ws.readyState === WebSocket.OPEN) ws.close(1012, "Publication transport recovered");
      }
    }
  }
  return {
    publishUserSignalLocal,
    publishRuntimeUsageSignal,
    reconnectUserSockets,
    registerUserSubscriber,
    publishUserSignal,
    publishUserSignalToUser,
    notifyFormerMembersLocal,
    notifyFormerMembers,
    listConnectedUserIds,
    listConnectedUserAccounts,
    broadcastNoticesToAllSockets,
    publishUserSignalInTransaction,
    hasUserSubscribers,
    hasAnyUserSubscribers,
    activeUserSocketMemberships,
    invalidateUserSocketsForMembership,
    resetUserHubForTests,
    checkpointUserSocketsForE2e,
  };
}
const singleton = globalThis as { __replicaUserHub?: ReturnType<typeof createUserHub> };
const hub =
  process.env.VITEST === "true"
    ? createUserHub()
    : (singleton.__replicaUserHub ??= createUserHub());
export const {
  publishUserSignalLocal,
  publishRuntimeUsageSignal,
  reconnectUserSockets,
  registerUserSubscriber,
  publishUserSignal,
  publishUserSignalToUser,
  notifyFormerMembersLocal,
  notifyFormerMembers,
  listConnectedUserIds,
  listConnectedUserAccounts,
  broadcastNoticesToAllSockets,
  publishUserSignalInTransaction,
  hasUserSubscribers,
  hasAnyUserSubscribers,
  activeUserSocketMemberships,
  invalidateUserSocketsForMembership,
  resetUserHubForTests,
  checkpointUserSocketsForE2e,
} = hub;
