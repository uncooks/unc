"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ReactNode,
} from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { useRouteEntities } from "@/contexts/route-entities";
import { sameTaskNavigation, type TaskNavigation } from "@/lib/task-navigation";

export interface TaskNavigationDestination extends TaskNavigation {
  projectId?: string;
  taskId?: string;
}

/** The route binds an acknowledgement token without subscribing the whole task view. */
export const TaskNavigationDestinationContext = createContext<
  TaskNavigationDestination | undefined
>(undefined);
const InPlaceTaskNavigateContext = createContext<((href: string) => void) | null>(null);

export function useInPlaceTaskNavigate() {
  return useContext(InPlaceTaskNavigateContext);
}

function currentHref(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

const TaskNavigationContext = createContext<{
  pending: TaskNavigation | null;
  navigate: (href: string) => void;
  complete: (destination: TaskNavigationDestination) => void;
} | null>(null);

/** Navigation completes when the destination content or error view commits. */
export function TaskNavigationProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<TaskNavigation | null>(null);
  const sequence = useRef(0);
  const [, startTransition] = useTransition();
  const pathname = usePathname();
  const search = useSearchParams();
  const { projectId, taskId } = useRouteEntities();
  const navigate = useCallback((href: string) => {
    if (currentHref() === href) return;
    const next = { id: ++sequence.current, href };
    setPending(next);
    startTransition(() => {
      try {
        window.history.pushState(null, "", href);
      } catch (error) {
        setPending((active) => (sameTaskNavigation(active, next) ? null : active));
        throw error;
      }
    });
  }, []);
  const complete = useCallback(
    (destination: TaskNavigationDestination) => {
      if (destination.href !== currentHref()) return;
      if (destination.projectId !== undefined && destination.projectId !== projectId) return;
      if (destination.taskId !== undefined && destination.taskId !== taskId) return;
      setPending((active) => (sameTaskNavigation(active, destination) ? null : active));
    },
    [projectId, taskId],
  );

  useEffect(() => {
    const cancelDeparted = () => {
      setPending((active) => (active && active.href !== currentHref() ? null : active));
    };
    cancelDeparted();
    window.addEventListener("popstate", cancelDeparted);
    window.addEventListener("hashchange", cancelDeparted);
    return () => {
      window.removeEventListener("popstate", cancelDeparted);
      window.removeEventListener("hashchange", cancelDeparted);
    };
  }, [pathname, search]);

  const value = useMemo(() => ({ pending, navigate, complete }), [pending, navigate, complete]);
  return (
    <InPlaceTaskNavigateContext.Provider value={navigate}>
      <TaskNavigationContext.Provider value={value}>{children}</TaskNavigationContext.Provider>
    </InPlaceTaskNavigateContext.Provider>
  );
}

export function useTaskNavigation() {
  return useContext(TaskNavigationContext);
}

/** Bind only the destination route's render; the outgoing view cannot acknowledge it. */
export function useTaskNavigationDestination(): TaskNavigationDestination | undefined {
  const navigation = useTaskNavigation();
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const { projectId, taskId } = useRouteEntities();
  const pending = navigation?.pending;
  return useMemo(() => {
    if (!pending) return undefined;
    const target = new URL(pending.href, window.location.origin);
    if (target.pathname !== pathname || target.searchParams.toString() !== search) return undefined;
    return { ...pending, projectId, taskId };
  }, [pending, pathname, search, projectId, taskId]);
}

/** Place only inside a usable content or terminal error branch, never a skeleton. */
export function TaskNavigationComplete({
  destination,
}: {
  destination?: TaskNavigationDestination;
}) {
  const complete = useTaskNavigation()?.complete;
  const scoped = useContext(TaskNavigationDestinationContext);
  const target = destination ?? scoped;
  useEffect(() => {
    if (target) complete?.(target);
  }, [complete, target]);
  return null;
}
