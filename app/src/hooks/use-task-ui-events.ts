"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  parseSpawnProgress,
  expireSpawnProgress,
  spawnProgressExpiresAt,
  reconcileSpawnProgress,
  type SpawnProgressAgent,
  type SpawnProgressMap,
} from "@/lib/spawn-progress";
import superjson from "superjson";
import type { UiEventWire } from "@/lib/ui-event-wire";
import {
  parseUiProvideAnswersAck,
  feedbackAckSchema,
  UI_WIRE_CAPABILITY_PARAMS,
  certifiedHorizon,
  serializeUiWsMessage,
  type FeedbackOutcome,
  type UiWsMessage,
  isUiReplayComplete,
  parseUiReplayComplete,
  parseUiEventBatchMessage,
  parseUiEventWireJson,
  routeTaskEntityChangeFrame,
  uiEventWireSchema,
  type UiProvideAnswersAck,
  type UiReplayCompleteFields,
} from "@/lib/ui-event-wire";
import type { TaskEntityChangeFrame } from "@/lib/task-entity-frame";
import type { TaskEntityFrameScope } from "@/lib/task-entity-frame-reconcile";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { stripSupersededDeltasFromWireEvents } from "@/lib/ui-event-wire-dedupe";
import {
  agentFilterForTask,
  agentFilterOnTaskSwitch,
  type TaskAgentFilter,
} from "@/lib/task-agent-filter";
import {
  appendTaskEvents,
  commitTaskReplay,
  journalPersistenceAvailable,
  openJournalSnapshot,
  resetJournalIncarnation,
  type JournalVerbosity,
  type StoredTaskEventRow,
} from "@/lib/client-db/db";
import { isRealtimeShutdown } from "@/contexts/realtime-shutdown";
import { createWsChannel, type WsChannel } from "@/lib/ws-channel";
import { browserServerReachability } from "@/lib/server-reachability";
import { clientCacheGeneration, isClientCacheGeneration } from "@/lib/client-cache/generation";
import { registerSyncSource } from "@/lib/sync-status";
import { handlePolicyClose } from "@/lib/auth-redirect";

// ---------------------------------------------------------------------------
// Module-level per-task event cache (survives task switches within a session)
// ---------------------------------------------------------------------------

export interface TaskEventCacheEntry {
  events: UiEventWire[];
  /** Certified resume cursor R (see `TaskMetaRow.resumeAfter`); the resume
   *  point only without IndexedDB, where this entry is the visit's history. */
  resumeAfter: string | null;
  /** The mode these events were received under. This cache bypasses IndexedDB
   *  synchronously, so without it a toggle would restore the previous mode's
   *  events straight past the journal check. */
  verbosity: JournalVerbosity;
}

const catchUpListeners = new Set<(taskId: string, events: UiEventWire[]) => void>();
export function mergeTaskCatchUpEvents(taskId: string, events: UiEventWire[]): void {
  for (const listener of catchUpListeners) listener(taskId, events);
}

/** LRU-ish cache: when full, evict the oldest inserted entry. */
const taskEventCache = new Map<string, TaskEventCacheEntry>();
const CACHE_MAX_TASKS = 10;

/** Records `taskId`'s received events for a fast restore on the next mount. */
export function rememberTaskEvents(taskId: string, entry: TaskEventCacheEntry): void {
  if (taskEventCache.size >= CACHE_MAX_TASKS && !taskEventCache.has(taskId)) {
    const firstKey = taskEventCache.keys().next().value;
    if (firstKey !== undefined) taskEventCache.delete(firstKey);
  }
  taskEventCache.set(taskId, entry);
}

/** Drops every task's cached events. Call on auth transitions (sign-out,
 * sign-in, invite sign-up) alongside `clearAllClientCache()` — a different
 * user on the same machine must never see the previous user's in-memory
 * cached chat events. */
export function resetTaskEventCache(): void {
  taskEventCache.clear();
}

/** True when this tab holds `taskId`'s `/ws/ui` events in memory under
 *  `verbosity`. An entry from the other mode does not count: the hook treats
 *  it as a miss. */
export function hasTaskEventCache(taskId: string, verbosity: JournalVerbosity): boolean {
  return taskEventCache.get(taskId)?.verbosity === verbosity;
}

/** Callback for non-persisted PtyOutput messages (base64 raw bytes). */
export type PtyOutputCallback = (base64: string) => void;

/** Callback for non-persisted task entity changes. */
export type TaskEntityFrameCallback = (msg: TaskEntityChangeFrame) => void;

// No inbound frame (event or the server's 30s app-level keepalive) within this
// window means the connection died silently — the browser often never fires
// `close` for a half-open socket. 45s tolerates one missed keepalive before we
// force a reconnect.
const WATCHDOG_MS = 45_000;
const EMPTY_PROGRESS: SpawnProgressMap = new Map();

/** Frames a replay may carry besides journal events. Anything else before the
 *  marker means the epoch saw data it could not store, so it must not certify. */
const CONTROL_FRAME_TYPES = new Set(["ping", "unc-test-checkpoint"]);

/** The visit's IndexedDB journal, hydrated before the socket connects. */
export interface TaskJournalHydration {
  taskId: string;
  verbosity: JournalVerbosity;
  events: UiEventWire[];
  maxId: string | null;
}

function idMax(a: string | null, b: string | null | undefined): string | null {
  if (b == null) return a;
  return a === null || b > a ? b : a;
}

function parseStoredEvent(taskId: string, row: StoredTaskEventRow): UiEventWire | null {
  try {
    const parsed = uiEventWireSchema.safeParse(superjson.parse(row.value));
    return parsed.success && parsed.data.id === row.eventId && parsed.data.taskId === taskId
      ? parsed.data
      : null;
  } catch {
    return null;
  }
}

/** One socket's replay: its appends, and whether its marker may certify a cursor. */
interface ReplayEpoch {
  /** R when the socket connected: the marker's compare-and-set expects it. */
  previous: string | null;
  /** Journal incarnation every write of the epoch is scoped to; null when nothing persists. */
  incarnation: string | null;
  chain: Promise<void>;
  failed: boolean;
  markerSeen: boolean;
}

/** Order-independent merge: union by id (incoming wins), id order, nothing
 *  below the newest `ConversationReset`, superseded deltas stripped. */
function mergeTaskEvents(prev: UiEventWire[], incoming: UiEventWire[]): UiEventWire[] {
  const byId = new Map(prev.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  let merged = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let resetIdx = -1;
  for (let i = merged.length - 1; i >= 0; i--) {
    if (merged[i]?.payload.type === "ConversationReset") {
      resetIdx = i;
      break;
    }
  }
  if (resetIdx > 0) merged = merged.slice(resetIdx);
  return stripSupersededDeltasFromWireEvents(merged);
}

export const REPLAY_COMPLETE_FALLBACK_MS = 10_000;

/**
 * Whether one visit's `/ws/ui` replay has completed. A visit is one run of the
 * socket effect, so A → B → A is three visits; a reader compares `taskId`
 * with its own task and treats any mismatch as not done.
 */
export interface TaskVisitReplay {
  taskId: string | undefined;
  visit: number;
  done: boolean;
}
let visitCounter = 0;

export function useTaskUiEvents(
  taskId: string | undefined,
  verbosity: JournalVerbosity,
  whenSlicesIdle: () => Promise<void>,
) {
  const [progressState, setProgressState] = useState<{
    taskId: string | undefined;
    frames: SpawnProgressMap;
  }>({ taskId, frames: new Map() });
  if (progressState.taskId !== taskId) {
    setProgressState({ taskId, frames: EMPTY_PROGRESS });
  }
  const spawnProgress = progressState.taskId === taskId ? progressState.frames : EMPTY_PROGRESS;
  // The runtime emits no idle-wait frame. Expiry must update both chats even
  // when no entity event or replacement telemetry arrives.
  useEffect(() => {
    if (spawnProgress.size === 0) return;
    const expiresAt = Math.min(...[...spawnProgress.values()].map(spawnProgressExpiresAt));
    const timer = setTimeout(
      () => {
        setProgressState((current) => {
          if (current.taskId !== taskId) return current;
          const frames = expireSpawnProgress(current.frames, Date.now());
          return frames === current.frames ? current : { ...current, frames };
        });
      },
      Math.max(0, expiresAt - Date.now()),
    );
    return () => {
      clearTimeout(timer);
    };
  }, [spawnProgress, taskId]);
  const reconcileSpawnProgressAgents = useCallback((agents: readonly SpawnProgressAgent[]) => {
    setProgressState((current) => {
      const frames = reconcileSpawnProgress(current.frames, agents);
      return frames === current.frames ? current : { ...current, frames };
    });
  }, []);
  const [events, setEvents] = useState<UiEventWire[]>([]);
  // The agent filter is tagged with its task, and the tag is checked in render:
  // a task switch drops the old task's filter in the same render that changes
  // `taskId`, so no deferred reset can land after the new task's selection.
  const [agentFilter, setAgentFilter] = useState<TaskAgentFilter>({ taskId, agentId: null });
  const [agentFilterTaskId, setAgentFilterTaskId] = useState(taskId);
  if (agentFilterTaskId !== taskId) {
    setAgentFilterTaskId(taskId);
    setAgentFilter((f) => agentFilterOnTaskSwitch(f, taskId));
  }
  const filterAgentId = agentFilterForTask(agentFilter, taskId);
  const setFilterAgentId = useCallback(
    (agentId: number | null) => {
      setAgentFilter({ taskId, agentId });
    },
    [taskId],
  );
  const selectFilterAgentForTask = useCallback((forTaskId: string, agentId: number | null) => {
    setAgentFilter({ taskId: forTaskId, agentId });
  }, []);
  const [connectionState, setConnectionState] = useState<"idle" | "open" | "reconnecting">("idle");
  const [visitReplay, setVisitReplay] = useState<TaskVisitReplay>({
    taskId: undefined,
    visit: 0,
    done: false,
  });
  const [provideAnswersAck, setProvideAnswersAck] = useState<UiProvideAnswersAck | null>(null);
  const [journal, setJournal] = useState<TaskJournalHydration | null>(null);
  // Newest id seen raw (before superseded-delta stripping) or covered by a
  // replay marker's `head`: what the chat's caught-up check compares.
  const [receivedHead, setReceivedHead] = useState<{ taskId: string; id: string } | null>(null);
  /** The visit's certified resume cursor R; never a received id. */
  const resumeRef = useRef<string | null>(null);
  // Replies only return on this socket. A local counter works on plain HTTP too.
  const nextFeedbackId = useRef(0);
  const feedbackReplies = useRef(new Map<string, (result: FeedbackOutcome) => void>());
  const channelRef = useRef<WsChannel<WebSocket> | null>(null);
  const onPtyOutputRef = useRef<PtyOutputCallback | null>(null);
  const onTaskEntityFrameRef = useRef<TaskEntityFrameCallback | null>(null);
  const onResyncRef = useRef<((scope?: TaskEntityFrameScope) => Promise<void>) | null>(null);
  useEffect(() => {
    const merge = (forTask: string, incoming: UiEventWire[]) => {
      if (forTask !== taskId || isRealtimeShutdown()) return;
      setEvents((current) => {
        const merged = mergeTaskEvents(current, incoming);
        if (taskId)
          rememberTaskEvents(taskId, {
            events: merged,
            resumeAfter: resumeRef.current,
            verbosity,
          });
        return merged;
      });
    };
    catchUpListeners.add(merge);
    return () => {
      catchUpListeners.delete(merge);
    };
  }, [taskId, verbosity]);

  useEffect(() => {
    const visit = ++visitCounter;
    // Visits are numbered in order, so neither write can undo a later visit's.
    queueMicrotask(() => {
      setVisitReplay((current) =>
        current.visit >= visit ? current : { taskId, visit, done: false },
      );
    });
    if (!taskId) {
      queueMicrotask(() => {
        setEvents([]);
        setConnectionState("idle");
        setProvideAnswersAck(null);
      });
      resumeRef.current = null;
      channelRef.current = null;
      return;
    }

    const replies = feedbackReplies.current;
    let active = true;
    const sync = registerSyncSource("task");
    const generation = clientCacheGeneration();
    const waitForCurrentSlices = () =>
      active && isClientCacheGeneration(generation) ? whenSlicesIdle() : Promise.resolve();
    const report = (state: typeof connectionState) => {
      setConnectionState(state);
      sync.report(state);
    };
    const resync = (scope?: TaskEntityFrameScope) => {
      const work = onResyncRef.current?.(scope);
      if (work) void sync.track(work.catch(() => undefined).then(waitForCurrentSlices));
    };
    const url = () => {
      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      // `verbose` is always stated: the server reads a missing one as the
      // unfiltered stream. `after` is the certified horizon; each socket is
      // one replay epoch that may advance it.
      const params = new URLSearchParams({
        taskId,
        verbose: verbosity === "verbose" ? "1" : "0",
        ...UI_WIRE_CAPABILITY_PARAMS,
      });
      if (resumeRef.current) {
        params.set("after", resumeRef.current);
      }
      epoch = {
        previous: resumeRef.current,
        incarnation,
        chain: Promise.resolve(),
        failed: false,
        markerSeen: false,
      };
      return `${proto}//${window.location.host}/ws/ui?${params.toString()}`;
    };

    const persists = journalPersistenceAvailable();
    let incarnation: string | null = null;
    let epoch: ReplayEpoch | null = null;
    let pendingMarker: { epoch: ReplayEpoch; fields: UiReplayCompleteFields } | null = null;
    const poisonEpoch = () => {
      if (epoch && !epoch.markerSeen) epoch.failed = true;
    };
    const advanceResume = (next: string) => {
      if (!active) return;
      resumeRef.current = next;
      const memo = taskEventCache.get(taskId);
      if (memo?.verbosity === verbosity) memo.resumeAfter = next;
    };
    const noteReceived = (id: string | null) => {
      if (id === null) return;
      setReceivedHead((current) =>
        current?.taskId === taskId && current.id >= id ? current : { taskId, id },
      );
    };
    // Appends are chained per epoch; the marker's flush commits its rows and
    // the cursor only after every earlier append of the epoch succeeded.
    const persistBatch = (
      batch: UiEventWire[],
      marked: { epoch: ReplayEpoch; fields: UiReplayCompleteFields } | null,
    ) => {
      const target = marked?.epoch ?? epoch;
      if (!target) return;
      // Not while signing out: this writes into the same Dexie tables
      // `clearAllClientCache` is about to empty, so a frame landing mid-purge
      // leaves the outgoing user's chat journal behind for the next session.
      if (isRealtimeShutdown()) {
        target.failed = true;
        return;
      }
      const rows = batch.map((e) => ({ eventId: e.id, value: superjson.stringify(e) }));
      const scoped = target.incarnation;
      if (!marked) {
        if (scoped !== null && rows.length > 0)
          target.chain = target.chain
            .then(() => appendTaskEvents(taskId, rows, { incarnation: scoped, generation }))
            .catch(() => {
              target.failed = true;
            });
        return;
      }
      const horizon = certifiedHorizon(marked.fields.horizon, marked.fields.capabilities);
      target.chain = target.chain.then(async () => {
        if (target.failed) return;
        if (scoped === null) {
          // Nothing persists: the mounted state is the visit's whole history.
          if (!persists && horizon !== null)
            advanceResume(idMax(target.previous, horizon) ?? horizon);
          return;
        }
        const next = horizon ?? target.previous;
        if (next === null) {
          // Nothing to certify: the marker's rows are a plain append.
          if (rows.length > 0)
            await appendTaskEvents(taskId, rows, { incarnation: scoped, generation }).catch(
              () => undefined,
            );
          return;
        }
        const committed = await commitTaskReplay(taskId, rows, {
          incarnation: scoped,
          generation,
          previous: target.previous,
          next,
        }).catch(() => false);
        if (committed && horizon !== null)
          advanceResume(idMax(target.previous, horizon) ?? horizon);
      });
    };

    // Buffer incoming events and flush on a short timer so the initial
    // catch-up (thousands of individual WS messages) collapses into a
    // handful of React state updates instead of one per message.
    //
    // We deliberately use `setTimeout` rather than `requestAnimationFrame`
    // here. iPadOS Safari has been observed to indefinitely defer rAF
    // callbacks scheduled before the first paint after a fresh document /
    // WS connection — exactly the catch-up burst we run on mount. Because
    // a new flush is only scheduled when the buffer goes from empty
    // (`flushTimer ??= …`), a single missed rAF strands every subsequent
    // message in the buffer and the chat appears silent forever.
    // `setTimeout` is unaffected by paint scheduling and fires reliably.
    const msgBuffer: UiEventWire[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    let replay: { finish: () => void; timeout: ReturnType<typeof setTimeout> } | undefined;
    let marker: typeof replay;
    // The visit's replay is complete once any of its sockets delivers the
    // `replayComplete` marker and the buffer ahead of it is applied, whatever
    // the transport called that open. A recoverable disconnect never
    // completes it, and there is no timeout: a failed catch-up closes the
    // socket, and the next socket's marker completes it.
    let visitDone = false;
    let visitMarker = false;
    const finishVisit = () => {
      if (visitDone) return;
      visitDone = true;
      visitMarker = false;
      setVisitReplay((current) =>
        current.visit > visit ? current : { taskId, visit, done: true },
      );
    };
    const finishReplay = () => {
      if (!replay) return;
      clearTimeout(replay.timeout);
      replay.finish();
      replay = undefined;
      marker = undefined;
    };
    const startReplay = () => {
      finishReplay();
      let finish!: () => void;
      const work = new Promise<void>((resolve) => {
        finish = resolve;
      });
      replay = { finish, timeout: setTimeout(finishReplay, REPLAY_COMPLETE_FALLBACK_MS) };
      void sync.track(work.then(waitForCurrentSlices));
    };

    const flushBuffer = () => {
      flushTimer = null;
      if (!active) return;
      const finishMarker = () => {
        if (marker && marker === replay) finishReplay();
      };
      const marked = pendingMarker;
      pendingMarker = null;
      const batch = msgBuffer.splice(0);
      if (batch.length === 0 && !marked) {
        finishMarker();
        if (visitMarker) finishVisit();
        return;
      }
      // The RAW batch goes to the IndexedDB journal — one transaction per
      // flush (this cadence), NOT per frame/message; a 1k-event catch-up
      // would otherwise reintroduce main-thread write jank. Deliberately NOT
      // the stripped `result` below: the journal mirrors the server's
      // `events` rows (superseded `AgentResponseDelta`s included) and dedup
      // runs at read/merge time, since a delta is only known-superseded once
      // its finalizing `AgentMessage` arrives.
      persistBatch(batch, marked);
      let rawHead: string | null = marked?.fields.head ?? null;
      for (const event of batch) rawHead = idMax(rawHead, event.id);
      noteReceived(rawHead);
      if (batch.length > 0) {
        setEvents((prev) => {
          const result = mergeTaskEvents(prev, batch);
          // Persist to module-level cache for fast restore on next task switch.
          rememberTaskEvents(taskId, {
            events: result,
            resumeAfter: resumeRef.current,
            verbosity,
          });
          return result;
        });
      }
      // Entity frames the server dropped while the replay ran are refetched
      // once the replay has applied.
      if (marked?.fields.resync) resync();
      finishMarker();
      if (visitMarker) finishVisit();
    };

    const onMessage = (raw: string) => {
      // Non-persisted PtyOutput and task entity messages have a different shape
      // (no id/taskId envelope) — intercept before normal parsing.
      try {
        const frame = JSON.parse(raw) as JsonValue;
        if (isUiReplayComplete(frame)) {
          const fields = parseUiReplayComplete(frame);
          if (epoch && fields && !epoch.markerSeen) {
            epoch.markerSeen = true;
            pendingMarker = { epoch, fields };
          }
          if (replay) marker = replay;
          if (!visitDone) visitMarker = true;
          if (replay || visitMarker || pendingMarker) flushTimer ??= setTimeout(flushBuffer, 16);
          return;
        }
        if (isJsonObject(frame)) {
          if (typeof frame.type === "string" && CONTROL_FRAME_TYPES.has(frame.type)) return;
          if (frame.type === "spawnProgress") {
            const progress = parseSpawnProgress(frame);
            if (progress) {
              setProgressState((current) => ({
                taskId,
                frames: new Map(current.taskId === taskId ? current.frames : []).set(
                  progress.agentId,
                  progress,
                ),
              }));
            }
            return;
          }
          if (frame.type === "ProvideFeedbackAck") {
            const ack = feedbackAckSchema.safeParse(frame);
            if (ack.success) replies.get(ack.data.requestId)?.(ack.data.outcome);
            return;
          }
          const answersAck = parseUiProvideAnswersAck(frame);
          if (answersAck) {
            setProvideAnswersAck(answersAck);
            return;
          }
          if (frame.type === "PtyOutput" && typeof frame.data === "string") {
            onPtyOutputRef.current?.(frame.data);
            return;
          }
          if (
            routeTaskEntityChangeFrame(
              frame,
              (message) => onTaskEntityFrameRef.current?.(message),
              resync,
            )
          ) {
            return;
          }
          // Catch-up batch. Feeds the same buffer as live per-event frames, so
          // the flush/journal/dedup path below is identical either way.
          if (frame.type === "EventBatch") {
            const batched = parseUiEventBatchMessage(frame);
            if (batched === null) poisonEpoch();
            else if (batched.length > 0) {
              msgBuffer.push(...batched);
              flushTimer ??= setTimeout(flushBuffer, 16);
            }
            return;
          }
        }
      } catch {
        /* fall through to normal parsing */
      }

      const parsed = parseUiEventWireJson(raw);
      if (parsed) {
        msgBuffer.push(parsed);
        flushTimer ??= setTimeout(flushBuffer, 16);
      } else {
        poisonEpoch();
      }
    };

    // One socket in flight at a time, with the connect-stall notice, liveness
    // watchdog and reconnect timer; see `ws-channel.ts`.
    const connect = () => {
      const channel = createWsChannel({
        url,
        createSocket: (target) => new WebSocket(target),
        reachability: browserServerReachability(),
        watchdogMs: WATCHDOG_MS,
        onConnecting: (isInitial) => {
          report(isInitial ? "open" : "reconnecting");
        },
        onConnectStalled: () => {
          report("reconnecting");
        },
        onOpen: (isInitial) => {
          // On reconnect (or a first socket that stalled), non-persisted task
          // frames may have been dropped.
          if (!isInitial) {
            startReplay();
            resync();
          }
          report("open");
        },
        onMessage,
        onDisconnect: (code) => {
          for (const reply of replies.values()) reply("retry");
          finishReplay();
          // Policy close (1008: unauthorized / task not found). Reconnecting
          // can't recover it, so don't hot-loop a new socket every 2s.
          if (code === 1008) {
            report("idle");
            // Terminal: no socket of this visit will replay anything.
            finishVisit();
            // Sends a signed-out user to `/login`, and revalidates route
            // access for a live session (a removed membership).
            handlePolicyClose();
            return null;
          }
          report("reconnecting");
          return 2000;
        },
      });
      channelRef.current = channel;
      channel.start();
    };

    // Restore cached events for this task, or start fresh. A cache entry from
    // the other verbosity is a MISS, not a restore — its events are the wrong
    // shape and its cursor is a cursor into the wrong stream.
    const memo = taskEventCache.get(taskId);
    const cached = memo?.verbosity === verbosity ? memo : undefined;
    queueMicrotask(() => {
      setEvents(cached?.events ?? []);
      setProvideAnswersAck(null);
      // Until the journal is open and the socket connects, the previous
      // task's state must not read as this one's.
      if (active) setConnectionState("reconnecting");
    });
    resumeRef.current = null;

    // Every visit start reads ONE IndexedDB snapshot, hydrates the history
    // from it, and only then connects with that snapshot's cursor, so the
    // rendered rows and the resume point always describe the same journal.
    // Without IndexedDB the memo is the visit's whole history since its first
    // full replay, so its cursor stands in. Failures degrade to a full replay.
    const openJournal = async (): Promise<{
      events: UiEventWire[];
      incarnation: string | null;
      resumeAfter: string | null;
    }> => {
      if (!persists)
        return { events: [], incarnation: null, resumeAfter: cached?.resumeAfter ?? null };
      const snapshot = await openJournalSnapshot(taskId, verbosity, { visit: true, generation });
      if (!snapshot) return { events: [], incarnation: null, resumeAfter: null };
      const events: UiEventWire[] = [];
      for (const row of snapshot.rows) {
        const event = parseStoredEvent(taskId, row);
        if (!event) {
          const fresh = await resetJournalIncarnation(taskId, snapshot.incarnation, {
            verbosity,
            generation,
          });
          return { events: [], incarnation: fresh, resumeAfter: null };
        }
        events.push(event);
      }
      return { events, incarnation: snapshot.incarnation, resumeAfter: snapshot.resumeAfter };
    };
    void openJournal()
      .catch(() => ({ events: [], incarnation: null, resumeAfter: null }))
      .then((opened) => {
        if (!active) return;
        incarnation = opened.incarnation;
        resumeRef.current = opened.resumeAfter;
        const maxId = opened.events.at(-1)?.id ?? null;
        setJournal({ taskId, verbosity, events: opened.events, maxId });
        noteReceived(maxId);
        connect();
      });

    return () => {
      active = false;
      sync.dispose();
      finishReplay();
      if (flushTimer !== null) clearTimeout(flushTimer);
      for (const reply of replies.values()) reply("retry");
      channelRef.current?.dispose();
      channelRef.current = null;
    };
  }, [taskId, verbosity, whenSlicesIdle]);

  /** Send a raw JSON message on the shared WebSocket. */
  const wsSend = useCallback((data: string): boolean => {
    const ws = channelRef.current?.socket();
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(data);
      return true;
    }
    return false;
  }, []);

  const sendFeedback = useCallback(
    (
      input:
        | Omit<Extract<UiWsMessage, { type: "provideFeedback" }>, "requestId">
        | Omit<Extract<UiWsMessage, { type: "dismissFeedback" }>, "requestId">,
    ) =>
      new Promise<FeedbackOutcome>((resolve) => {
        nextFeedbackId.current += 1;
        const requestId = `feedback-${String(nextFeedbackId.current)}`;
        const finish = (result: FeedbackOutcome) => {
          clearTimeout(timer);
          feedbackReplies.current.delete(requestId);
          resolve(result);
        };
        // Leave headroom for the runtime command timeout and transport.
        const timer = setTimeout(() => {
          finish("retry");
        }, 45_000);
        feedbackReplies.current.set(requestId, finish);
        try {
          if (!wsSend(serializeUiWsMessage({ ...input, requestId }))) finish("retry");
        } catch {
          finish("retry");
        }
      }),
    [wsSend],
  );
  const provideFeedback = useCallback(
    (input: Omit<Extract<UiWsMessage, { type: "provideFeedback" }>, "type" | "requestId">) =>
      sendFeedback({ type: "provideFeedback", ...input }),
    [sendFeedback],
  );
  const dismissFeedback = useCallback(
    (input: Omit<Extract<UiWsMessage, { type: "dismissFeedback" }>, "type" | "requestId">) =>
      sendFeedback({ type: "dismissFeedback", ...input }),
    [sendFeedback],
  );

  /** Register/unregister a PtyOutput callback. */
  const setOnPtyOutput = useCallback((cb: PtyOutputCallback | null) => {
    onPtyOutputRef.current = cb;
  }, []);

  /** Register or unregister a task entity frame callback. */
  const setOnTaskEntityFrame = useCallback((cb: TaskEntityFrameCallback | null) => {
    onTaskEntityFrameRef.current = cb;
  }, []);

  /** Register/unregister a reconnect-resync callback (fired on non-initial open). */
  const setOnResync = useCallback(
    (cb: ((scope?: TaskEntityFrameScope) => Promise<void>) | null) => {
      onResyncRef.current = cb;
    },
    [],
  );

  const journalHydration =
    journal !== null && journal.taskId === taskId && journal.verbosity === verbosity
      ? journal
      : null;
  const receivedHeadId =
    receivedHead !== null && receivedHead.taskId === taskId ? receivedHead.id : null;

  return {
    events,
    journal: journalHydration,
    receivedHeadId,
    spawnProgress,
    reconcileSpawnProgressAgents,
    connectionState,
    visitReplay,
    provideAnswersAck,
    provideFeedback,
    dismissFeedback,
    wsSend,
    setOnPtyOutput,
    setOnTaskEntityFrame,
    setOnResync,
    filterAgentId,
    setFilterAgentId,
    selectFilterAgentForTask,
  };
}
