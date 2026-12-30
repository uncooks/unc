"use client";

import {
  TaskNavigationComplete,
  TaskNavigationDestinationContext,
  useTaskNavigationDestination,
} from "@/contexts/task-navigation";
import { notFound } from "next/navigation";
import { useLayoutEffect } from "react";
import { Button } from "@/components/ui/button";
import { TaskChatView } from "@/components/task-chat-view";
import { TaskPageSkeleton } from "@/components/task-page-skeleton";
import { useRouteEntities } from "@/contexts/route-entities";
import { useMarkTaskSeen } from "@/hooks/use-mark-task-seen";
import { setTaskPageMounted } from "@/lib/task-history-traversal";

/**
 * The task page. Ids come from `RouteEntityProvider`, which reads the URL and
 * answers from the client cache, so a switch between cached tasks renders in
 * the same frame. Only a task the cache does not hold waits on
 * `project.resolveRoute`, behind the task skeleton.
 */
export function TaskRoute() {
  const navigation = useTaskNavigationDestination();
  const { projectId, taskId, taskStatus, retryTaskRoute } = useRouteEntities();
  // Tells the popstate guard (`lib/task-history-traversal.ts`) that a
  // back/forward onto a task URL can keep this mounted tree.
  useLayoutEffect(() => {
    setTaskPageMounted(true);
    return () => {
      setTaskPageMounted(false);
    };
  }, []);
  useMarkTaskSeen(
    taskStatus === "ready" ? (projectId ?? null) : null,
    taskStatus === "ready" ? (taskId ?? null) : null,
  );

  if (taskStatus === "missing") notFound();
  if (taskStatus === "ready" && projectId && taskId) {
    // Keyed by task id so a switch remounts TaskChatView and resets all of its
    // internal state (editTitle, prefsInitialized, etc.) without imperative
    // resets during render.
    return (
      <TaskNavigationDestinationContext.Provider value={navigation}>
        <TaskChatView key={taskId} projectId={projectId} taskId={taskId} />
      </TaskNavigationDestinationContext.Provider>
    );
  }
  if (taskStatus === "error") {
    return (
      <div className="surface-page flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="flex flex-col gap-3">
          <TaskNavigationComplete destination={navigation} />
          <p className="text-sm text-destructive">Task details could not be loaded.</p>
          <Button variant="outline" size="sm" onClick={retryTaskRoute}>
            Retry
          </Button>
        </div>
      </div>
    );
  }
  return <TaskPageSkeleton data-testid="task-route-resolving" />;
}
