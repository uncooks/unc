"use client";

import { useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import { readClientBootstrap, seedClientBootstrap } from "@/lib/client-cache/bootstrap";
import { clientCacheGeneration, isClientCacheGeneration } from "@/lib/client-cache/generation";
import { startClientCacheWriter } from "@/lib/client-cache/writer";
import { CACHE_BUSTER } from "@/lib/client-cache/policy";
import { AppShellSkeleton } from "@/components/app-shell-skeleton";

export function ClientCacheBootstrap({
  userId,
  children,
}: {
  userId: string;
  children: ReactNode;
}) {
  const queryClient = useQueryClient();
  const cache = useTaskEntityCache();
  const [readyUser, setReadyUser] = useState<string | null>(null);
  useEffect(() => {
    const generation = clientCacheGeneration();
    let active = true;
    let settled = false;
    let writer: ReturnType<typeof startClientCacheWriter> | undefined;
    const mount = () => {
      if (!active || settled || !isClientCacheGeneration(generation)) return;
      settled = true;
      writer = startClientCacheWriter(queryClient, cache, { userId, buster: CACHE_BUSTER });
      setReadyUser(userId);
    };
    const timer = setTimeout(mount, 1500);
    void readClientBootstrap({ userId, buster: CACHE_BUSTER })
      .then((bootstrap) => {
        if (!active || settled || !isClientCacheGeneration(generation)) return;
        if (bootstrap) seedClientBootstrap(queryClient, cache, bootstrap);
        clearTimeout(timer);
        mount();
      })
      .catch(() => {
        clearTimeout(timer);
        mount();
      });
    return () => {
      active = false;
      clearTimeout(timer);
      writer?.stop();
    };
  }, [queryClient, cache, userId]);
  // The server render and every frame before the seed land here. The shell
  // providers sit above this gate, so the skeleton fills the real shell row.
  if (readyUser !== userId) return <AppShellSkeleton />;
  return children;
}
