"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { TaskEntityCache } from "@/lib/task-entity-cache";

const TaskEntityCacheContext = createContext<TaskEntityCache | null>(null);

export function TaskEntityCacheProvider({
  queryClient,
  children,
}: {
  queryClient: QueryClient;
  children: ReactNode;
}) {
  const [cache] = useState(() => new TaskEntityCache());
  useEffect(() => cache.attach(queryClient), [cache, queryClient]);
  return <TaskEntityCacheContext value={cache}>{children}</TaskEntityCacheContext>;
}

export function useTaskEntityCache(): TaskEntityCache {
  const cache = useContext(TaskEntityCacheContext);
  if (!cache) throw new Error("useTaskEntityCache must be used inside TaskEntityCacheProvider");
  return cache;
}
