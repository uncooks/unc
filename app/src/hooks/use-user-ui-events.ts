"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { TaskCardRecovery } from "@/lib/task-card-recovery";
import { createTaskCardRecoveryController } from "@/lib/task-card-recovery";
import type { MalformedTaskCardScope, UserSignal } from "@/lib/user-event-wire";
import { parseUserSignalFrameJson } from "@/lib/user-event-wire";
import type { JournalHeadsResult } from "@/lib/journal-heads-wire";
import {
  createJournalHeadsRequester,
  type JournalHeadsRequester,
  type RequestJournalHeads,
} from "@/lib/journal-heads-client";
import { createWsChannel, type WsChannel } from "@/lib/ws-channel";
import { registerSyncSource, type RealtimeConnectionState } from "@/lib/sync-status";
import { browserServerReachability, whenOnline } from "@/lib/server-reachability";
import {
  clientCacheGeneration,
  isClientCacheGeneration,
  onClientCacheReset,
} from "@/lib/client-cache/generation";
import { handlePolicyClose } from "@/lib/auth-redirect";
import { invalidateDraftUploads, setUploadSocket } from "@/lib/upload-link-authority";
import { setHistoricalCommitSocket } from "@/lib/historical-branch-open";
import {
  KEEPALIVE_SILENCE_TOLERANCE_MS,
  readyStateOf,
  shouldReconnectOnOnline,
  shouldReconnectOnVisible,
} from "@/lib/ws-visibility";

export type UserSignalDispatch = (signal: UserSignal) => void;

export type UserSignalFrameRoute = "dispatched" | "ignored" | "recovery" | "journalHeads";

export function routeUserSignalFrame(
  raw: string,
  dispatch: UserSignalDispatch,
  recover: (scope: MalformedTaskCardScope) => void,
  onJournalHeads?: (result: JournalHeadsResult) => void,
): UserSignalFrameRoute {
  const frame = parseUserSignalFrameJson(raw);
  if (frame.kind === "signal") {
    dispatch(frame.signal);
    return "dispatched";
  }
  if (frame.kind === "journalHeads") {
    onJournalHeads?.(frame.result);
    return "journalHeads";
  }
  if (frame.kind === "malformedTaskCard") {
    recover(frame.scope);
    return "recovery";
  }
  return "ignored";
}

// No inbound frame (real signal or the server's app-level keepalive, which it
// sends every 30s) within this window means the connection died silently — the
// browser often never fires `close` for a half-open socket. Shared with the
// visibility decision in `ws-visibility.ts`, which reads the same silence to
// tell a dead socket from an idle one.
const WATCHDOG_MS = KEEPALIVE_SILENCE_TOLERANCE_MS;

export function useUserUiEvents(
  dispatch: UserSignalDispatch,
  enabled = true,
  onResync?: () => Promise<void>,
  recoverTaskCard?: TaskCardRecovery,
  onVisible?: () => Promise<void> | undefined,
  onSubscribed?: () => Promise<void>,
) {
  const [connectionState, setConnectionState] = useState<RealtimeConnectionState>("idle");
  const dispatchRef = useRef(dispatch);
  useEffect(() => {
    dispatchRef.current = dispatch;
  }, [dispatch]);
  // Stored in a ref so swapping the callback never tears down the socket.
  const onResyncRef = useRef(onResync);
  useEffect(() => {
    onResyncRef.current = onResync;
  }, [onResync]);
  const recoverTaskCardRef = useRef(recoverTaskCard);
  useEffect(() => {
    recoverTaskCardRef.current = recoverTaskCard;
  }, [recoverTaskCard]);
  const onVisibleRef = useRef(onVisible);
  useEffect(() => {
    onVisibleRef.current = onVisible;
  }, [onVisible]);
  const onSubscribedRef = useRef(onSubscribed);
  useEffect(() => {
    onSubscribedRef.current = onSubscribed;
  }, [onSubscribed]);
  const journalHeadsRef = useRef<JournalHeadsRequester | null>(null);

  useEffect(() => {
    if (!enabled) {
      queueMicrotask(() => {
        setConnectionState("idle");
      });
      return;
    }

    let active = true;
    const sync = registerSyncSource("user");
    const report = (state: RealtimeConnectionState) => {
      // A lost or replaced socket can miss repository and access changes.
      if (state === "reconnecting") setRepositorySocket(null);
      setConnectionState(state);
      sync.report(state);
    };
    const generation = clientCacheGeneration();
    // `channel` is assigned right below; the recovery callback only runs once
    // frames arrive, after that.
    let channel: WsChannel<WebSocket> | null = null;
    const journalHeads = createJournalHeadsRequester({
      send: (message) => {
        const socket = channel?.socket();
        if (socket?.readyState !== WebSocket.OPEN) return false;
        socket.send(message);
        return true;
      },
    });
    journalHeadsRef.current = journalHeads;
    const recoveryController = createTaskCardRecoveryController({
      recover: (scope) => recoverTaskCardRef.current?.(scope),
      whenOnline,
      onPendingChange: (pending) => {
        if (!active || channel?.socket()?.readyState !== WebSocket.OPEN) return;
        report(pending ? "recovering" : "open");
      },
    });

    const deferredRecovery = new Map<string, MalformedTaskCardScope>();
    const deferredLists = new Set<string>();
    let needsResync = false;
    let subscription: "waiting" | "deferred" | "caughtUp" = "waiting";
    const catchUpSubscription = () => {
      if (document.visibilityState === "hidden") {
        subscription = "deferred";
        return;
      }
      subscription = "caughtUp";
      const work = onSubscribedRef.current?.();
      if (work) void sync.track(work);
    };
    const stopReset = onClientCacheReset(() => {
      deferredRecovery.clear();
      deferredLists.clear();
      needsResync = false;
    });
    const resync = () => {
      if (!active || !isClientCacheGeneration(generation)) return;
      if (document.visibilityState === "hidden") {
        needsResync = true;
        return;
      }
      deferredLists.clear();
      needsResync = false;
      const work = onResyncRef.current?.();
      if (work) void sync.track(work);
    };
    const recover = (scope: MalformedTaskCardScope) => {
      if (!active || !isClientCacheGeneration(generation)) return;
      if (document.visibilityState === "hidden") {
        deferredRecovery.set(scope.taskId, scope);
        return;
      }
      recoveryController.request(scope);
    };
    const dispatchVisible = (signal: UserSignal) => {
      if (!active || !isClientCacheGeneration(generation)) return;
      if (signal.type === "taskListChanged") invalidateDraftUploads(signal.projectId);
      if (document.visibilityState === "hidden") {
        if (signal.type === "taskCardChanged") {
          recover({ projectId: signal.projectId, taskId: signal.taskId });
          return;
        }
        if (signal.type === "taskListChanged") {
          deferredLists.add(signal.projectId);
          return;
        }
      }
      // Entity frames reach the cache-scoped coalescer on both transports.
      dispatchRef.current(signal);
    };

    channel = createWsChannel({
      url: () => {
        const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
        return `${proto}//${window.location.host}/ws/user`;
      },
      createSocket: (url) => new WebSocket(url),
      reachability: browserServerReachability(),
      watchdogMs: WATCHDOG_MS,
      onConnecting: (isInitial) => {
        report(isInitial ? "open" : "reconnecting");
      },
      onConnectStalled: () => {
        report("reconnecting");
      },
      onOpen: (isInitial) => {
        subscription = "waiting";
        journalHeads.onOpen();
        // On a reconnect (not the initial mount, whose queries fetch on their
        // own — unless its socket stalled, which the channel reports as a
        // reconnect), resync: `/ws/user` has no `?after=` catch-up like `/ws/ui`, so
        // any signal published while we were disconnected was dropped. Pull
        // fresh state so e.g. a pending ask_user question surfaces without a
        // manual page reload.
        if (!isInitial) {
          setRepositorySocket(null);
          resync();
        }
        report(recoveryController.hasPending() ? "recovering" : "open");
      },
      onMessage: (raw) => {
        const route = routeUserSignalFrame(raw, dispatchVisible, recover, (result) => {
          journalHeads.onResult(result);
        });
        // The channel fences frames by socket identity. Both frame types
        // require registration in the authenticated user hub.
        if (
          active &&
          isClientCacheGeneration(generation) &&
          (route === "dispatched" || route === "journalHeads")
        ) {
          setRepositorySocket(channel?.socket() ?? null);
          if (subscription === "waiting") catchUpSubscription();
        }
      },
      onDisconnect: (code) => {
        report("reconnecting");
        journalHeads.onDisconnect();
        // Policy close (1008: no session / no active org). A tight 2s retry is
        // pointless — the rejection won't clear that fast — but we must not go
        // permanently dead either (e.g. an authenticated user with no active
        // org, or a client session that's stale-valid while the server session
        // expired, where `enabled` never flips). Back off to a slow retry so it
        // self-heals without churning sockets. Other closes (including the
        // browser failing a hung handshake) and the watchdog reconnect quickly. With the session gone,
        // `handlePolicyClose` navigates to `/login` before that retry runs.
        if (code === 1008) {
          handlePolicyClose();
          return 30_000;
        }
        return 2000;
      },
    });
    channel.start();

    // Proactive reconcile on tab visibility / network regain. `/ws/user` has no
    // `?after=` replay, and a zombie-open socket in a background tab drops
    // `taskCardChanged` frames without ever firing `close`, so the left-nav card
    // can stay stale long after the chat (which self-heals via replay) is
    // correct. The watchdog's own timer is throttled while hidden and may not
    // have fired yet on return. Force a clean reconnect for that case — its
    // `onopen` fires `onResync` → cache invalidate. A socket that is merely
    // idle is left alone; see `ws-visibility.ts` for why silence, not hidden
    // duration, is what separates the two. `forceReconnect` leaves a scheduled
    // reconnect (2s, or the 30s 1008 policy-close backoff) to run on its own.
    const onVisibility = () => {
      if (!active || !channel || !isClientCacheGeneration(generation)) return;
      if (document.visibilityState === "hidden") return;
      if (deferredRecovery.size > 0) {
        const deferred = [...deferredRecovery.values()];
        void sync.track(
          Promise.all(deferred.map((scope) => recoveryController.requestAndWait(scope))).then(
            () => undefined,
          ),
        );
      }
      deferredRecovery.clear();
      const msSinceLastFrame = Date.now() - channel.lastFrameAt();
      const socketState = readyStateOf(channel.socket());
      if (shouldReconnectOnVisible({ msSinceLastFrame, socketState })) {
        channel.forceReconnect();
      } else if (socketState === "open") {
        if (subscription === "deferred") catchUpSubscription();
        // A replacement handshake consumes deferred lists via resync on open.
        if (needsResync) resync();
        else {
          for (const projectId of deferredLists)
            dispatchRef.current({ type: "taskListChanged", projectId });
          deferredLists.clear();
        }
      }
      const visibleWork = onVisibleRef.current?.();
      if (visibleWork) void sync.track(visibleWork);
    };

    const onOnline = () => {
      if (!active || !channel || !isClientCacheGeneration(generation)) return;
      if (shouldReconnectOnOnline(readyStateOf(channel.socket()))) {
        channel.forceReconnect();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);

    return () => {
      active = false;
      setRepositorySocket(null);
      sync.dispose();
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
      deferredRecovery.clear();
      stopReset();
      recoveryController.dispose();
      journalHeads.dispose();
      if (journalHeadsRef.current === journalHeads) journalHeadsRef.current = null;
      channel?.dispose();
      channel = null;
    };
  }, [enabled]);

  // Stable across reconnects and remounts of the socket effect. With no live
  // channel (disabled, or signed out) the answer is `null`.
  const requestJournalHeads = useCallback<RequestJournalHeads>(
    (verbosity, cursors) =>
      journalHeadsRef.current?.request(verbosity, cursors) ?? Promise.resolve(null),
    [],
  );

  return { connectionState, requestJournalHeads };
}

function setRepositorySocket(socket: WebSocket | null) {
  setHistoricalCommitSocket(socket);
  setUploadSocket(socket);
}
