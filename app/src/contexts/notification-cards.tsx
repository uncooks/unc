"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import { trpc } from "@/components/providers";
import type { NotificationCard, NotificationSnapshot } from "@/lib/notifications";
import {
  closeEndedOsNotifications,
  mergeNotificationCards,
  NotificationCardsStore,
  type NotificationCardsState,
} from "@/lib/notification-card-store";

import {
  isViewedTaskPresent,
  ViewedTaskAckController,
  VIEWED_TASK_INPUT_WINDOW_MS,
} from "@/lib/viewed-task-ack";

const ViewedTaskContext = createContext<ViewedTaskAckController | null>(null);
const noViewedTask = () => null;

export function useRegisterViewedTask(taskId: string): void {
  const controller = useContext(ViewedTaskContext);
  useLayoutEffect(() => controller?.register(taskId), [controller, taskId]);
}

export function useVisibleNotificationCards(): readonly NotificationCard[] {
  const controller = useContext(ViewedTaskContext);
  const taskId = useSyncExternalStore(
    controller?.subscribe ?? subscribeEmpty,
    controller?.getSnapshot ?? noViewedTask,
    noViewedTask,
  );
  const cards = useNotificationCards();
  return useMemo(() => cards.filter((card) => card.taskId !== taskId), [cards, taskId]);
}

const empty: NotificationCardsState = new Map();
const emptySnapshot = () => empty;
const subscribeEmpty = () => () => undefined;
const NotificationCardsContext = createContext<NotificationCardsStore | null>(null);
const NotificationCardsSinkContext = createContext<
  ((snapshot: NotificationSnapshot) => void) | null
>(null);
export function useNotificationCards(): readonly NotificationCard[] {
  const store = useContext(NotificationCardsContext);
  const state = useSyncExternalStore(
    store?.subscribe ?? subscribeEmpty,
    store?.getSnapshot ?? emptySnapshot,
    emptySnapshot,
  );
  return useMemo(() => mergeNotificationCards(state), [state]);
}
export function useNotificationCardsSink(): ((snapshot: NotificationSnapshot) => void) | null {
  return useContext(NotificationCardsSinkContext);
}

export function NotificationCardsProvider({ children }: { children: React.ReactNode }) {
  const [store] = useState(() => new NotificationCardsStore());
  const utils = trpc.useUtils();
  const { mutateAsync: acknowledge } = trpc.notifications.ack.useMutation({
    onSuccess: () => {
      void utils.notifications.list.invalidate();
    },
  });
  const [viewedTask] = useState(
    () =>
      new ViewedTaskAckController({
        readCards: () => mergeNotificationCards(store.getSnapshot()),
        isPresent: (lastInputAt) =>
          isViewedTaskPresent({
            now: Date.now(),
            lastInputAt,
            visible: document.visibilityState === "visible",
            focused: document.hasFocus(),
          }),
        ack: async (taskId) => {
          await acknowledge({ taskId });
        },
      }),
  );
  useEffect(() => {
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const onInput = () => {
      viewedTask.recordInput(Date.now());
      clearTimeout(expiry);
      // The eligibility boundary includes the exact 120000th millisecond.
      expiry = setTimeout(viewedTask.evaluate, VIEWED_TASK_INPUT_WINDOW_MS + 1);
    };
    const inputEvents = ["pointerdown", "pointermove", "keydown", "wheel", "touchstart"] as const;
    for (const event of inputEvents)
      document.addEventListener(event, onInput, { capture: true, passive: true });
    document.addEventListener("visibilitychange", viewedTask.evaluate);
    window.addEventListener("focus", viewedTask.evaluate);
    window.addEventListener("blur", viewedTask.evaluate);
    const unsubscribe = store.subscribe(viewedTask.evaluate);
    return () => {
      clearTimeout(expiry);
      unsubscribe();
      for (const event of inputEvents) document.removeEventListener(event, onInput, true);
      document.removeEventListener("visibilitychange", viewedTask.evaluate);
      window.removeEventListener("focus", viewedTask.evaluate);
      window.removeEventListener("blur", viewedTask.evaluate);
    };
  }, [store, viewedTask]);
  const snapshotQuery = trpc.notifications.list.useQuery(undefined, {
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });
  useEffect(() => {
    const retract = () => {
      if (!("serviceWorker" in navigator)) return;
      void navigator.serviceWorker
        .getRegistration()
        .then((registration) => {
          if (registration)
            return closeEndedOsNotifications(registration, store.getRetractionSnapshot);
          return undefined;
        })
        .catch(() => {
          /* OS notifications are optional browser capabilities. */
        });
    };
    return store.subscribe(retract);
  }, [store]);
  const apply = useCallback(
    (snapshot: NotificationSnapshot) => {
      store.apply(snapshot);
    },
    [store],
  );
  useEffect(() => {
    if (snapshotQuery.data) store.applyList(snapshotQuery.data);
  }, [snapshotQuery.data, store]);
  return (
    <NotificationCardsSinkContext.Provider value={apply}>
      <NotificationCardsContext.Provider value={store}>
        <ViewedTaskContext.Provider value={viewedTask}>{children}</ViewedTaskContext.Provider>
      </NotificationCardsContext.Provider>
    </NotificationCardsSinkContext.Provider>
  );
}
