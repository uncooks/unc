import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { isSystemInputKind } from "@/lib/is-system-input-kind";
import { projectHandoffEvents } from "@/server/engine/handoff-authority";
import { isHandoffTranscriptEvent } from "@/server/engine/handoff-event";
import { withTaskEventPublication } from "@/server/engine/task-telemetry-publication";
import { browserPublications, type BrowserPublicationPort } from "@/server/replica/browser";
import { ulid } from "ulid";
import { WebSocket } from "ws";
import { events } from "@/server/db/schema";
import {
  isUiHiddenJournalEvent,
  uiEventWireFromRow,
  legacyFeedbackWire,
  NO_UI_WIRE_CAPABILITIES,
  uiWireAdmitsRow,
  type UiWireCapabilities,
} from "@/server/ui/event-wire";
import {
  type VerbosityInput,
  isVisibleAtVerbosity,
  type ChatVerbosity,
} from "@/lib/transcript-verbosity";
import type { AppDb } from "@/server/db/client";
import {
  runAuthorizedUiTaskFanout,
  runAuthorizedUiTaskFanoutInTransaction,
  type SocketMembershipIdentity,
  type UiTaskFanoutCandidate,
  type UiTaskSocketIdentity,
} from "@/server/ui/membership-authority";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export type EventRow = typeof events.$inferSelect;
/** A replicated event by id: the receiver loads the row inside the task's publication slot. */
export interface ReplicatedEventRef {
  taskId: string;
  id: string;
  load: () => Promise<EventRow | undefined>;
}
export interface PtyExecutionWitness {
  agentId: string;
  runtimeId: string;
  executionGeneration: number;
  turnIncarnationId: string;
}
export interface PtyStreamerEntry extends PtyExecutionWitness {
  streamId: string;
}
/** Live event ids a held subscriber may record before its socket is closed 1012. */
export const UI_HELD_SUBSCRIBER_MAX_IDS = 5000;
/**
 * Drain rounds a connect replay waits for its held set to empty. A task that
 * publishes during every round would otherwise hold the marker forever; past
 * this many rounds one final round holds the task's publication turn, drains
 * the remaining ids, and only then sends the marker and switches to direct
 * sends.
 */
export const UI_HELD_DRAIN_MAX_ROUNDS = 3;

/**
 * A subscriber registered before its connect replay. Until released it records
 * only the ids of transcript rows published to its task (no bytes) and drops
 * every other frame; the connection drains the ids through the authorized
 * catch-up read, then releases it.
 */
export interface HeldUiTaskSubscription {
  off: () => void;
  /** Recorded ids since the last call, cleared. */
  takeHeld: () => string[];
  /** Remember `ConversationReset` ids the replay or drain sent, so a later live copy is skipped. */
  noteSentResets: (ids: Iterable<string>) => void;
  /**
   * When no ids are pending: call `onRelease(resync)` and switch to direct
   * sends in the same tick, returning true. `resync` reports dropped
   * non-transcript frames.
   */
  releaseIfEmpty: (onRelease: (resync: boolean) => void) => boolean;
}

export function createUiHub(replication: () => BrowserPublicationPort = browserPublications) {
  interface HeldState {
    ids: Set<string>;
    droppedFrames: boolean;
  }
  interface UiTaskSubscriber {
    ws: WebSocket;
    verbosity: ChatVerbosity;
    capabilities: UiWireCapabilities;
    identity: UiTaskSocketIdentity;
    /** Non-null while the connect replay runs (see `HeldUiTaskSubscription`). */
    held: HeldState | null;
    /** `ConversationReset` ids already sent; a duplicate would drop newer rows in old clients. */
    sentResets: Set<string>;
  }

  const socketsByTaskId = new Map<string, Map<WebSocket, UiTaskSubscriber>>();

  // PTY streaming: tracks which WS connections have active streams.
  // taskId → Map<WebSocket, exact execution witness>

  const ptyStreamersByTaskId = new Map<string, Map<WebSocket, PtyStreamerEntry>>();

  function subscribe(
    taskId: string,
    ws: WebSocket,
    verbosity: ChatVerbosity,
    identity: UiTaskSocketIdentity,
    held: boolean,
    capabilities: UiWireCapabilities,
  ): UiTaskSubscriber {
    let set = socketsByTaskId.get(taskId);
    if (!set) {
      set = new Map();
      socketsByTaskId.set(taskId, set);
    }
    const subscriber: UiTaskSubscriber = {
      ws,
      verbosity,
      identity,
      capabilities,
      held: held ? { ids: new Set(), droppedFrames: false } : null,
      sentResets: new Set(),
    };
    set.set(ws, subscriber);
    return subscriber;
  }

  /** Held subscribers of the task record the row id instead of receiving it. */
  function recordHeldEvent(taskId: string, id: string): void {
    const set = socketsByTaskId.get(taskId);
    if (!set) return;
    for (const subscriber of set.values()) {
      const { held, ws } = subscriber;
      if (!held || ws.readyState !== WebSocket.OPEN) continue;
      held.ids.add(id);
      if (held.ids.size > UI_HELD_SUBSCRIBER_MAX_IDS) {
        held.ids.clear();
        ws.close(1012, "Replay backlog overflow");
      }
    }
  }

  /** A held subscriber drops a non-transcript frame and owes its client a resync. */
  function dropsFrame(subscriber: UiTaskSubscriber): boolean {
    if (!subscriber.held) return false;
    subscriber.held.droppedFrames = true;
    return true;
  }

  function unsubscribe(taskId: string, ws: WebSocket): void {
    const set = socketsByTaskId.get(taskId);
    if (!set) {
      return;
    }
    set.delete(ws);
    if (set.size === 0) {
      socketsByTaskId.delete(taskId);
    }
  }

  /** Register a UI client socket for live task events; returns unsubscribe
   *  cleanup. `verbosity` is the mode this socket's catch-up was filtered under —
   *  live events must be filtered the same way or the client's journal stops
   *  being a prefix of the stream it was promised. */
  function registerUiTaskSubscriber(
    taskId: string,
    ws: WebSocket,
    verbosity: ChatVerbosity,
    identity: UiTaskSocketIdentity,
    options?: { held?: false; capabilities?: UiWireCapabilities },
  ): () => void;
  function registerUiTaskSubscriber(
    taskId: string,
    ws: WebSocket,
    verbosity: ChatVerbosity,
    identity: UiTaskSocketIdentity,
    options: { held: true; capabilities?: UiWireCapabilities },
  ): HeldUiTaskSubscription;
  function registerUiTaskSubscriber(
    taskId: string,
    ws: WebSocket,
    verbosity: ChatVerbosity,
    identity: UiTaskSocketIdentity,
    {
      held = false,
      capabilities = NO_UI_WIRE_CAPABILITIES,
    }: { held?: boolean; capabilities?: UiWireCapabilities } = {},
  ): (() => void) | HeldUiTaskSubscription {
    const subscriber = subscribe(taskId, ws, verbosity, identity, held, capabilities);
    const off = () => {
      if (socketsByTaskId.get(taskId)?.get(ws) === subscriber) unsubscribe(taskId, ws);
    };
    if (!held) return off;
    return {
      off,
      takeHeld: () => {
        const state = subscriber.held;
        if (!state) return [];
        const ids = [...state.ids];
        state.ids.clear();
        return ids;
      },
      noteSentResets: (ids) => {
        for (const id of ids) subscriber.sentResets.add(id);
      },
      releaseIfEmpty: (onRelease) => {
        const state = subscriber.held;
        if (!state) return true;
        if (state.ids.size > 0) return false;
        onRelease(state.droppedFrames);
        subscriber.held = null;
        return true;
      },
    };
  }

  function closeRevoked(ws: WebSocket): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.close(1008, "Authorization revoked");
    } catch (error) {
      console.error("[ws-ui] Error closing revoked subscriber:", error);
    }
  }

  function eventCandidates(
    subscribers: Map<WebSocket, UiTaskSubscriber>,
    row: EventRow,
    visibility: VerbosityInput,
    text: string,
    legacyText = text,
  ): UiTaskFanoutCandidate[] {
    const candidates: UiTaskFanoutCandidate[] = [];
    const resetId = row.payload.type === "ConversationReset" ? row.id : null;
    for (const subscriber of subscribers.values()) {
      const { ws, verbosity, identity } = subscriber;
      if (ws.readyState !== WebSocket.OPEN || subscriber.held) continue;
      if (!isVisibleAtVerbosity(visibility, verbosity)) continue;
      if (!uiWireAdmitsRow(row, subscriber.capabilities)) continue;
      if (resetId !== null && subscriber.sentResets.has(resetId)) continue;
      candidates.push({
        identity,
        send: () => {
          if (resetId !== null) {
            if (subscriber.sentResets.has(resetId)) return;
            subscriber.sentResets.add(resetId);
          }
          try {
            ws.send(subscriber.capabilities.boundFeedback ? text : legacyText);
          } catch (err) {
            console.error(`[ws-ui] Error sending event to subscriber:`, err);
          }
        },
        reject: () => {
          closeRevoked(ws);
        },
      });
    }
    return candidates;
  }

  async function publishUiTaskEventWithAdmission(
    admission: (candidates: readonly UiTaskFanoutCandidate[]) => Promise<void>,
    row: EventRow,
  ): Promise<void> {
    if (isUiHiddenJournalEvent(row.payload)) return;
    if (row.payload.type === "SystemInput" && !isSystemInputKind(row.payload.kind)) return;
    const set = socketsByTaskId.get(row.taskId);
    if (!set || set.size === 0) {
      return;
    }
    // Broadcasting is a side effect of a control-plane write that has ALREADY
    // committed, and `uiEventWireFromRow` throws on any row the strict wire schema
    // doesn't recognise. Letting that escape aborts the caller mid-flow — a
    // `gateReject` field added to `SystemInput` but not to the wire schema turned
    // every plan-validation nudge into an `invalid_union` error thrown out of
    // `submit_plan`, so the coordinator got a Zod dump instead of the instruction
    // while the anchor row it was counted against stayed committed. A row the UI
    // cannot render is a UI bug; it must not become a write-path failure.
    let text: string;
    let legacyText: string | undefined;
    try {
      const wire = uiEventWireFromRow(row);
      text = JSON.stringify(wire);
      if (wire.payload.type === "FeedbackRequested")
        legacyText = JSON.stringify(legacyFeedbackWire(wire));
    } catch (err) {
      console.error(
        `[ws-ui] Unserializable event ${row.id} (${row.eventType}) on task ${row.taskId}:`,
        err,
      );
      return;
    }
    // Serialized once per wire shape, then skipped per socket — the same row usually goes to
    // every viewer, and only the concise ones drop any of them.
    // Read kind and tool positionally, exactly as the
    // SQL side reads `payload->>'kind'` / `payload->>'tool'` — most payload
    // variants have neither, so this is a lookup, not a narrowing.
    const payload = row.payload as Partial<Record<"kind" | "tool", string>>;
    const visibility = {
      eventType: row.eventType,
      payloadKind: payload.kind ?? null,
      tool: payload.tool ?? null,
      uncover: row.payload.type === "McpToolCall" ? row.payload.uncover : undefined,
    };
    await admission(eventCandidates(set, row, visibility, text, legacyText));
  }

  /** Handoff content is projected for each human while the live authority locks remain held. */
  async function publishHandoffEvent(db: AppDbOrTx, row: EventRow): Promise<void> {
    const subscribers = socketsByTaskId.get(row.taskId);
    if (!subscribers) return;

    for (const subscriber of subscribers.values()) {
      if (subscriber.ws.readyState !== WebSocket.OPEN || subscriber.held) continue;
      await projectHandoffEvents(db, [row], subscriber.identity.userId, async (tx, projected) => {
        const visible = projected[0];
        if (!visible) return;
        if (visible.payload.type === "SystemInput" && !isSystemInputKind(visible.payload.kind))
          return;
        const text = JSON.stringify(uiEventWireFromRow(visible));
        const payload = visible.payload as Partial<Record<"kind" | "tool", string>>;
        const candidates = eventCandidates(
          new Map([[subscriber.ws, subscriber]]),
          visible,
          {
            eventType: visible.eventType,
            payloadKind: payload.kind ?? null,
            tool: payload.tool ?? null,
            uncover: visible.payload.type === "McpToolCall" ? visible.payload.uncover : undefined,
          },
          text,
        );
        await runAuthorizedUiTaskFanoutInTransaction(tx, row.taskId, candidates);
      });
    }
  }

  /** This replica's fanout of one row. The caller holds the task's publication slot. */
  async function fanoutUiTaskEvent(db: AppDb, row: EventRow): Promise<void> {
    recordHeldEvent(row.taskId, row.id);
    if (isHandoffTranscriptEvent(row)) return publishHandoffEvent(db, row);
    await publishUiTaskEventWithAdmission(
      (candidates) => runAuthorizedUiTaskFanout(db, row.taskId, candidates),
      row,
    );
  }

  /**
   * Local-only delivery, the receiving replica's entry point. Replica receipts
   * run concurrently, so the task's publication slot is taken before loading
   * the row a reference names. A later receipt of the task then cannot fan out
   * first.
   */
  function publishUiTaskEventLocal(db: AppDb, row: EventRow | ReplicatedEventRef): Promise<void> {
    return withTaskEventPublication(row.taskId, row.id, async () => {
      const loaded = "load" in row ? await row.load() : row;
      if (!loaded) return;
      await fanoutUiTaskEvent(db, loaded);
    });
  }

  async function publishUiTaskEvent(db: AppDb, row: EventRow): Promise<void> {
    await withTaskEventPublication(row.taskId, row.id, async () => {
      await fanoutUiTaskEvent(db, row);
      await replication().publish(db, { type: "task-event", taskId: row.taskId, eventId: row.id });
    });
  }
  async function publishUiTaskRaw(db: AppDb, taskId: string, text: string): Promise<void> {
    await publishUiTaskRawLocal(db, taskId, text);
    await replication().publish(db, { type: "task-raw", taskId, text });
  }
  async function publishUiTaskRawByVerbosity(
    db: AppDb,
    taskId: string,
    texts: Readonly<Record<ChatVerbosity, string>>,
  ): Promise<void> {
    await publishUiTaskRawByVerbosityLocal(db, taskId, texts);
    await replication().publish(db, { type: "task-verbosity", taskId, texts });
  }
  function publishPtyOutput(source: PtyExecutionWitness, data: string): void {
    publishPtyOutputLocal(source, data);
    replication().pty({ source, data });
  }
  async function publishUiTaskEventInTransaction(tx: AppDbOrTx, row: EventRow): Promise<void> {
    recordHeldEvent(row.taskId, row.id);
    if (isHandoffTranscriptEvent(row)) await publishHandoffEvent(tx, row);
    else
      await publishUiTaskEventWithAdmission(
        (candidates) => runAuthorizedUiTaskFanoutInTransaction(tx, row.taskId, candidates),
        row,
      );
    await replication().publishInTransaction(tx, {
      type: "task-event",
      taskId: row.taskId,
      eventId: row.id,
    });
  }

  /** True when at least one browser is currently viewing this task (has an open
   *  `/ws/ui` socket). Used to skip snapshot recomputation for unviewed tasks. */
  function hasUiTaskSubscribers(taskId: string): boolean {
    const set = socketsByTaskId.get(taskId);
    return replication().enabled || (set?.size ?? 0) > 0;
  }

  /** True when at least one browser is viewing ANY task (has an open `/ws/ui`
   *  socket). A cheap map-size gate for fan-out paths that would otherwise query
   *  the DB to find a target task id before they even know whether anyone's
   *  watching (e.g. the goal-children parent push). */
  function hasAnyUiTaskSubscribers(): boolean {
    return replication().enabled || socketsByTaskId.size > 0;
  }

  /** Broadcast a pre-serialized, non-persisted control frame to one task's sockets. */
  async function publishUiTaskRawLocal(db: AppDb, taskId: string, text: string): Promise<void> {
    const set = socketsByTaskId.get(taskId);
    if (!set || set.size === 0) return;
    // Non-persisted task frames are not transcript rows
    // and carry no verbosity dimension — every viewer gets them.
    const candidates: UiTaskFanoutCandidate[] = [];
    for (const subscriber of set.values()) {
      const { ws, identity } = subscriber;
      if (ws.readyState !== WebSocket.OPEN || dropsFrame(subscriber)) continue;
      candidates.push({
        identity,
        send: () => {
          try {
            ws.send(text);
          } catch (err) {
            console.error(`[ws-ui] Error sending frame to subscriber for task ${taskId}:`, err);
          }
        },
        reject: () => {
          closeRevoked(ws);
        },
      });
    }
    await runAuthorizedUiTaskFanout(db, taskId, candidates);
  }

  /** Broadcast a subscriber-specific frame selected by transcript verbosity. */
  async function publishUiTaskRawByVerbosityLocal(
    db: AppDb,
    taskId: string,
    textByVerbosity: Readonly<Record<ChatVerbosity, string>>,
  ): Promise<void> {
    const set = socketsByTaskId.get(taskId);
    if (!set || set.size === 0) return;
    const candidates: UiTaskFanoutCandidate[] = [];
    for (const subscriber of set.values()) {
      const { ws, identity, verbosity } = subscriber;
      if (ws.readyState !== WebSocket.OPEN || dropsFrame(subscriber)) continue;
      candidates.push({
        identity,
        send: () => {
          try {
            ws.send(textByVerbosity[verbosity]);
          } catch (err) {
            console.error(`[ws-ui] Error sending frame to subscriber for task ${taskId}:`, err);
          }
        },
        reject: () => {
          closeRevoked(ws);
        },
      });
    }
    await runAuthorizedUiTaskFanout(db, taskId, candidates);
  }

  // ---------------------------------------------------------------------------
  // PTY output (non-persisted, only sent to active streamers)
  // ---------------------------------------------------------------------------

  /**
   * Fan a terminal chunk out to the browsers streaming this exact execution.
   *
   * Synchronous and database-free on purpose. `PtyOutput` is the highest-volume
   * signal on the wire and carries no durable effect, so it must never open a
   * transaction, take a row lock, or await anything: a share lock here once
   * deadlocked against the spawn path's `FOR UPDATE` on the same agent row and
   * took the whole runtime socket down with it.
   *
   * The fencing evidence all arrives with the frame instead. The runtime stamps
   * the emitting process's `spawnIncarnationId`, and `ptyStreamStart` captured
   * the authorized agent, runtime, generation, and incarnation before it
   * registered. Bytes move only when the two witnesses are equal, so output from
   * a superseded execution, a replacement incarnation, or a runtime that reuses
   * or spoofs an agent id matches nothing.
   *
   * Membership is admitted at registration, not per chunk. A revoked membership
   * closes the socket (locally on commit, elsewhere within one 250 ms
   * `ui_membership_invalidations` poll) and the `readyState` check below then
   * drops everything that follows.
   */
  function publishPtyOutputLocal(source: PtyExecutionWitness, data: string): void {
    // Nothing may await between reading a registration and sending to it. That
    // is what makes the old object-identity recheck before `ws.send` unnecessary
    // here: a stop plus replacement on the same socket cannot interleave with a
    // synchronous loop. Cleanup still compares by identity (`removePtyStreamer`).
    let text: string | undefined;
    // A task can have several live agents, and several tasks can stream at once.
    // The registry is small (one entry per viewer with an open terminal), so the
    // scan costs far less than the lookup it replaces.
    for (const [taskId, map] of ptyStreamersByTaskId) {
      const subscribers = socketsByTaskId.get(taskId);
      if (!subscribers) continue;
      for (const [ws, streamer] of map) {
        if (
          streamer.agentId !== source.agentId ||
          streamer.runtimeId !== source.runtimeId ||
          streamer.executionGeneration !== source.executionGeneration ||
          streamer.turnIncarnationId !== source.turnIncarnationId
        )
          continue;
        if (ws.readyState !== WebSocket.OPEN) continue;
        const subscriber = subscribers.get(ws);
        if (!subscriber || subscriber.held) continue;
        text ??= JSON.stringify({ type: "PtyOutput", agentId: source.agentId, data });
        try {
          ws.send(text);
        } catch {
          /* socket failure is handled by close cleanup */
        }
      }
    }
  }

  /**
   * Register a PTY streamer. Returns { streamId, first } where `first` is true
   * if this is the only active streamer (caller should send PtyStreamStart).
   */
  function addPtyStreamer(
    taskId: string,
    ws: WebSocket,
    witness: PtyExecutionWitness,
    reservedStreamId?: string,
  ): { streamId: string; first: boolean } {
    let map = ptyStreamersByTaskId.get(taskId);
    const first = !map || map.size === 0;
    if (!map) {
      map = new Map();
      ptyStreamersByTaskId.set(taskId, map);
    }
    const existing = map.get(ws);
    if (existing) return { streamId: existing.streamId, first: false };
    const streamId = reservedStreamId ?? ulid();
    map.set(ws, { streamId, ...witness });
    replication().viewersChanged();
    return { streamId, first };
  }

  /// A stream the control plane has asked the runtime for but not yet registered.
  ///
  /// `ptyStreamStart` dispatches the command and waits for its ACK before
  /// `addPtyStreamer` runs, so between those two a viewer is attaching and
  /// invisible. Anything that acts on "nobody is watching this agent" — the
  /// geometry heal — would otherwise be free to run in that gap and resize a
  /// terminal somebody is opening.
  interface PendingPtyStart {
    witness: PtyExecutionWitness;
  }
  const pendingPtyStartsBySocket = new Map<WebSocket, Map<string, PendingPtyStart>>();

  /** Hold a place for a stream being admitted. Returns the release. */
  function reservePtyStart(ws: WebSocket, witness: PtyExecutionWitness): () => void {
    let byAgent = pendingPtyStartsBySocket.get(ws);
    if (!byAgent) {
      byAgent = new Map();
      pendingPtyStartsBySocket.set(ws, byAgent);
    }
    const reservation: PendingPtyStart = { witness };
    byAgent.set(witness.agentId, reservation);
    replication().viewersChanged();
    return () => {
      const current = pendingPtyStartsBySocket.get(ws);
      if (current?.get(witness.agentId) !== reservation) return;
      current.delete(witness.agentId);
      if (current.size === 0) pendingPtyStartsBySocket.delete(ws);
      replication().viewersChanged();
    };
  }

  /**
   * Whether any viewer is watching this agent's PTY through this process —
   * registered, or still being admitted.
   *
   * Scans the registry rather than indexing it, the way `publishPtyOutput` does:
   * one entry per open terminal is a small thing to walk.
   */
  function hasLivePtyViewerForAgent(agentId: string): boolean {
    if (replication().hasRemotePtyViewer(agentId)) return true;
    for (const map of ptyStreamersByTaskId.values()) {
      for (const [ws, streamer] of map) {
        if (streamer.agentId === agentId && ws.readyState === WebSocket.OPEN) return true;
      }
    }
    for (const byAgent of pendingPtyStartsBySocket.values()) {
      if (byAgent.has(agentId)) return true;
    }
    return false;
  }

  function getPtyStreamer(taskId: string, ws: WebSocket): PtyStreamerEntry | null {
    return ptyStreamersByTaskId.get(taskId)?.get(ws) ?? null;
  }

  /**
   * Unregister the exact PTY registration captured before an async remote stop.
   * Object identity matters: a replacement can reuse the same socket and wire
   * fields while the stop awaits authorization or an ACK.
   */
  function removePtyStreamer(
    taskId: string,
    ws: WebSocket,
    expected: PtyStreamerEntry,
  ): { streamId: string; agentId: string; last: boolean } | null {
    const map = ptyStreamersByTaskId.get(taskId);
    if (!map) return null;
    const entry = map.get(ws);
    if (entry !== expected) return null;
    map.delete(ws);
    const last = map.size === 0;
    if (last) ptyStreamersByTaskId.delete(taskId);
    replication().viewersChanged();
    return { streamId: entry.streamId, agentId: entry.agentId, last };
  }

  /** Test hook for asserting the server-side socket registry. */
  function ptyStreamerEntriesForTests(
    taskId: string,
  ): { ws: WebSocket; entry: PtyStreamerEntry }[] {
    if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
    return Array.from(ptyStreamersByTaskId.get(taskId) ?? [], ([ws, entry]) => ({ ws, entry }));
  }

  function uiSubscriberCountForTests(taskId: string): number {
    if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
    return socketsByTaskId.get(taskId)?.size ?? 0;
  }

  function uiSubscriberEntriesForTests(
    taskId: string,
  ): { ws: WebSocket; identity: UiTaskSocketIdentity }[] {
    if (process.env.VITEST !== "true") throw new Error("test hook is unavailable");
    return Array.from(socketsByTaskId.get(taskId)?.values() ?? [], ({ ws, identity }) => ({
      ws,
      identity,
    }));
  }

  function activeUiSocketMemberships(): SocketMembershipIdentity[] {
    const identities = new Map<string, SocketMembershipIdentity>();
    for (const subscribers of socketsByTaskId.values()) {
      for (const { identity } of subscribers.values()) {
        identities.set(identity.membershipId, identity);
      }
    }
    return [...identities.values()];
  }

  function invalidateUiSocketsForMembership(identity: SocketMembershipIdentity): void {
    for (const subscribers of socketsByTaskId.values()) {
      for (const subscriber of subscribers.values()) {
        if (
          subscriber.identity.membershipId === identity.membershipId &&
          subscriber.identity.accountId === identity.accountId &&
          subscriber.identity.userId === identity.userId
        ) {
          closeRevoked(subscriber.ws);
        }
      }
    }
  }

  /** Test hook: clear subscriber map (close sockets first in tests if needed). */
  function resetUiHubForTests(): void {
    socketsByTaskId.clear();
    ptyStreamersByTaskId.clear();
    pendingPtyStartsBySocket.clear();
  }

  /** Ordered behind prior writes on each authenticated browser stream. */
  function checkpointTaskSocketsForE2e(accountId: string, userId: string, id: string): number {
    if (!e2eFixturesEnabled()) throw new Error("E2E only");
    let sent = 0;
    for (const subscribers of socketsByTaskId.values()) {
      for (const { ws, identity, held } of subscribers.values()) {
        if (
          held === null &&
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

  function localPtyViewers(): string[] {
    const ids = new Set<string>();
    for (const map of ptyStreamersByTaskId.values()) {
      for (const [ws, entry] of map) if (ws.readyState === WebSocket.OPEN) ids.add(entry.agentId);
    }
    for (const [ws, map] of pendingPtyStartsBySocket) {
      if (ws.readyState === WebSocket.OPEN) for (const id of map.keys()) ids.add(id);
    }
    return [...ids];
  }
  function reconnectUiSockets(taskId?: string): void {
    const groups =
      taskId === undefined ? [...socketsByTaskId.values()] : [socketsByTaskId.get(taskId)];
    for (const subscribers of groups) {
      if (!subscribers) continue;
      for (const { ws } of subscribers.values()) {
        if (ws.readyState === WebSocket.OPEN) ws.close(1012, "Publication transport recovered");
      }
    }
  }
  return {
    localPtyViewers,
    reconnectUiSockets,
    publishUiTaskEventLocal,
    publishUiTaskRawLocal,
    publishUiTaskRawByVerbosityLocal,
    publishPtyOutputLocal,
    registerUiTaskSubscriber,
    publishUiTaskEvent,
    publishUiTaskEventInTransaction,
    hasUiTaskSubscribers,
    hasAnyUiTaskSubscribers,
    publishUiTaskRaw,
    publishUiTaskRawByVerbosity,
    publishPtyOutput,
    addPtyStreamer,
    reservePtyStart,
    hasLivePtyViewerForAgent,
    getPtyStreamer,
    removePtyStreamer,
    ptyStreamerEntriesForTests,
    uiSubscriberCountForTests,
    uiSubscriberEntriesForTests,
    activeUiSocketMemberships,
    invalidateUiSocketsForMembership,
    resetUiHubForTests,
    checkpointTaskSocketsForE2e,
  };
}
const singleton = globalThis as { __replicaUiHub?: ReturnType<typeof createUiHub> };
const hub =
  process.env.VITEST === "true" ? createUiHub() : (singleton.__replicaUiHub ??= createUiHub());
export const {
  localPtyViewers,
  reconnectUiSockets,
  publishUiTaskEventLocal,
  publishUiTaskRawLocal,
  publishUiTaskRawByVerbosityLocal,
  publishPtyOutputLocal,
  registerUiTaskSubscriber,
  publishUiTaskEvent,
  publishUiTaskEventInTransaction,
  hasUiTaskSubscribers,
  hasAnyUiTaskSubscribers,
  publishUiTaskRaw,
  publishUiTaskRawByVerbosity,
  publishPtyOutput,
  addPtyStreamer,
  reservePtyStart,
  hasLivePtyViewerForAgent,
  getPtyStreamer,
  removePtyStreamer,
  ptyStreamerEntriesForTests,
  uiSubscriberCountForTests,
  uiSubscriberEntriesForTests,
  activeUiSocketMemberships,
  invalidateUiSocketsForMembership,
  resetUiHubForTests,
  checkpointTaskSocketsForE2e,
} = hub;
