"use client";

import { useCallback, useSyncExternalStore } from "react";
import type { RuntimeToolchainsStatus } from "@/server/db/schema";

interface ToolchainsPreparation {
  toolchainsStatus?: RuntimeToolchainsStatus | null;
  toolchainsPreparingUntil?: string | null;
}

function serverSnapshot(): boolean {
  return false;
}

/** Let a mounted indicator expire even if there is no terminal install signal. */
export function useToolchainsPreparing(runtime: ToolchainsPreparation | null | undefined): boolean {
  const until =
    runtime?.toolchainsStatus === "preparing" && runtime.toolchainsPreparingUntil
      ? Date.parse(runtime.toolchainsPreparingUntil)
      : 0;
  const getSnapshot = useCallback(() => until > Date.now(), [until]);
  const subscribe = useCallback(
    (notify: () => void) => {
      const remaining = until - Date.now();
      if (!(remaining > 0)) return () => undefined;
      const timer = setTimeout(notify, remaining);
      return () => {
        clearTimeout(timer);
      };
    },
    [until],
  );
  return useSyncExternalStore(subscribe, getSnapshot, serverSnapshot);
}
