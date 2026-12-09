"use client";

import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";
import { mergeRuntimeUsage, type RuntimeUsageStore } from "@/lib/runtime-usage-store";
import type { RuntimeUsageByAdapter } from "@/server/db/json-types";

export const RuntimeUsageContext = createContext<RuntimeUsageStore | null>(null);
const emptySnapshot = () => undefined;
const unsubscribeNoop = () => undefined;

/** Call outside conditional tooltip content so closed tooltips retain HTTP seeds too. */
export function useRuntimeUsage(
  runtimeId: string | null | undefined,
  seed: RuntimeUsageByAdapter | null | undefined,
): RuntimeUsageByAdapter | undefined {
  const store = useContext(RuntimeUsageContext);
  const subscribe = useCallback(
    (listener: () => void) =>
      store && runtimeId ? store.subscribe(runtimeId, listener) : unsubscribeNoop,
    [store, runtimeId],
  );
  const getSnapshot = useCallback(
    () => (runtimeId ? store?.get(runtimeId) : undefined),
    [store, runtimeId],
  );
  const current = useSyncExternalStore(subscribe, getSnapshot, emptySnapshot);
  useLayoutEffect(() => {
    if (runtimeId) store?.apply(runtimeId, seed);
  }, [store, runtimeId, seed]);
  return mergeRuntimeUsage(current, seed);
}
