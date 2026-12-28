"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getTaskSliceInvalidationCoalescer } from "@/lib/task-slice-invalidation-coalescer";
import { useRouteEntities } from "@/contexts/route-entities";
import {
  useTaskUiEvents,
  type PtyOutputCallback,
  type TaskVisitReplay,
} from "@/hooks/use-task-ui-events";
import { useApplyTaskEntityFrame } from "@/hooks/use-apply-task-entity-frame";
import { useChatVerbose } from "@/components/chat-verbose";
import { useRealtimeShutdown } from "@/contexts/realtime-shutdown";
import { trpc } from "@/components/providers";
import { useTaskEventJournal } from "@/hooks/use-task-event-journal";
import { useNormalizedTaskSnapshot } from "@/hooks/use-task-entity-cache";
import type { UiEventWire, UiProvideAnswersAck } from "@/lib/ui-event-wire";

interface TaskUiEventsContextValue {
  spawnProgress: ReturnType<typeof useTaskUiEvents>["spawnProgress"];
  reconcileSpawnProgressAgents: ReturnType<typeof useTaskUiEvents>["reconcileSpawnProgressAgents"];
  events: UiEventWire[];
  /** Newest event id received raw or covered by a replay marker's `head`. */
  receivedHeadId: string | null;
  /** `/ws/ui` connection state — used to detect a dead socket so the chat's
   *  catch-up loading state can't hang forever (see `isTaskChatCaughtUp`). */
  connectionState: "idle" | "open" | "reconnecting";
  /** The current visit's `/ws/ui` replay state; compare its `taskId` with the
   *  shown task, since registration lags the routed task by a render. */
  visitReplay: TaskVisitReplay;
  wsSend: (data: string) => boolean;
  provideAnswersAck: UiProvideAnswersAck | null;
  provideFeedback: ReturnType<typeof useTaskUiEvents>["provideFeedback"];
  dismissFeedback: ReturnType<typeof useTaskUiEvents>["dismissFeedback"];
  setOnPtyOutput: (cb: PtyOutputCallback | null) => void;
  filterAgentId: number | null;
  /** Sets the filter for the task currently shown. */
  setFilterAgentId: (id: number | null) => void;
  /** Sets the filter for `taskId`, which may not be the shown task yet: a
   *  freshly mounted `TaskChatView` writes before its registration renders. */
  selectFilterAgentForTask: (taskId: string, agentId: number | null) => void;
  /**
   * Register the active task's internal ids so the `/ws/ui` connection targets
   * them immediately. The route now carries slugs + a task number, so
   * `useRouteEntities` only resolves the ULIDs asynchronously; `TaskChatView`
   * already has them as props and registers them here so the transcript's
   * catch-up never waits on (or races) that resolution. Pass `(undefined,
   * undefined)` on unmount to fall back to the route-resolved ids.
   */
  registerActiveTask: (projectId: string | undefined, taskId: string | undefined) => void;
}

const TaskUiEventsContext = createContext<TaskUiEventsContextValue | null>(null);

export function TaskUiEventsProvider({ children }: { children: ReactNode }) {
  const route = useRouteEntities();
  // A mounted TaskChatView registers its (server-resolved) ids; prefer those
  // over the asynchronously route-resolved ones so the socket connects without a
  // resolution round-trip. Off a task page nothing is registered → fall back.
  const [registered, setRegistered] = useState<{ projectId?: string; taskId?: string }>({});
  const registerActiveTask = useCallback(
    (projectId: string | undefined, taskId: string | undefined) => {
      setRegistered({ projectId, taskId });
    },
    [],
  );

  const projectId = registered.taskId ? registered.projectId : route.projectId;
  const taskId = registered.taskId ?? route.taskId;

  const chatVerbose = useChatVerbose();
  // Dropping the task id closes `/ws/ui`. Signing out has to stop ingest before
  // the cache purge, and unmounting this provider only happens after it.
  const shutdown = useRealtimeShutdown();
  const queryClient = useQueryClient();
  const whenSlicesIdle = useCallback(
    () => getTaskSliceInvalidationCoalescer(queryClient).whenIdle(),
    [queryClient],
  );
  const utils = trpc.useUtils();
  const value = useTaskUiEvents(
    shutdown ? undefined : taskId,
    chatVerbose ? "verbose" : "concise",
    whenSlicesIdle,
  );
  const snapshot = useNormalizedTaskSnapshot(
    { projectId: projectId ?? "", taskId: taskId ?? "" },
    { enabled: Boolean(projectId && taskId) && !shutdown },
  );
  const meta = trpc.task.taskMetaSlice.useQuery(
    { projectId: projectId ?? "", taskId: taskId ?? "" },
    { enabled: Boolean(projectId && taskId && snapshot.data) && !shutdown },
  );
  const events = useTaskEventJournal({
    taskId,
    mode: chatVerbose ? "verbose" : "concise",
    liveEvents: value.events,
    journal: value.journal,
    metadataLoaded: meta.data !== undefined,
    floor: meta.data?.task.eventsVisibleAfterId,
    enabled: !shutdown,
  });
  const { setOnTaskEntityFrame, setOnResync, setOnReplayVersion } = value;
  const { applyTaskEntityFrame, healTaskEntity, reachTaskVersion } = useApplyTaskEntityFrame();

  // `task.snapshot` carries `latestEventId`, which the server resolves under
  // the viewer's verbosity — a stale one is what the chat's catch-up check
  // waits on, so it must be refetched when the mode changes. Driven off the
  // resolved value rather than the toggle call site so a cross-tab change
  // (mirrored onto the attribute by `ui-theme.tsx`) refetches too.
  const firstVerbosity = useRef(chatVerbose);
  useEffect(() => {
    if (firstVerbosity.current === chatVerbose) return;
    firstVerbosity.current = chatVerbose;
    void utils.task.snapshot.invalidate();
  }, [chatVerbose, utils]);

  // Apply `/ws/ui` entity frames into the cache, and heal once on reconnect or
  // when a replay covers a newer task version than the page holds.
  useEffect(() => {
    setOnTaskEntityFrame(applyTaskEntityFrame);
    setOnResync(
      projectId && taskId && !shutdown
        ? (scope) => healTaskEntity(scope ?? { projectId, taskId })
        : null,
    );
    setOnReplayVersion(
      projectId && taskId && !shutdown
        ? (version, heal) => {
            reachTaskVersion({ projectId, taskId }, version, heal);
          }
        : null,
    );
    return () => {
      setOnTaskEntityFrame(null);
      setOnResync(null);
      setOnReplayVersion(null);
    };
  }, [
    setOnTaskEntityFrame,
    setOnResync,
    setOnReplayVersion,
    applyTaskEntityFrame,
    healTaskEntity,
    reachTaskVersion,
    projectId,
    taskId,
    shutdown,
  ]);

  const ctxValue = useMemo<TaskUiEventsContextValue>(
    () => ({ ...value, events, registerActiveTask }),
    [value, events, registerActiveTask],
  );

  return <TaskUiEventsContext.Provider value={ctxValue}>{children}</TaskUiEventsContext.Provider>;
}

export function useTaskUiEventsContext(): TaskUiEventsContextValue {
  const ctx = useContext(TaskUiEventsContext);
  if (!ctx) {
    throw new Error("useTaskUiEventsContext must be used within TaskUiEventsProvider");
  }
  return ctx;
}
