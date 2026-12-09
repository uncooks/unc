"use client";

import { useMemo, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getRequestActivity } from "@/lib/request-activity";

const idle = () => false;

export function useRequestActivity(): boolean {
  const client = useQueryClient();
  const activity = useMemo(() => getRequestActivity(client), [client]);
  return useSyncExternalStore(activity.subscribe, activity.getSnapshot, idle);
}
