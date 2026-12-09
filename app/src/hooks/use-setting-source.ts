"use client";

import { useQueryClient, type QueryKey } from "@tanstack/react-query";
import { confirmAsyncQuery } from "@/lib/async-value-core";

export function useSettingSource<T>(queryKey: QueryKey, read: () => T | undefined) {
  const queryClient = useQueryClient();
  return {
    confirm: () => confirmAsyncQuery(queryClient, queryKey),
    source: { queryClient, queryKey, read },
  };
}
