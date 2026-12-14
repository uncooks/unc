import { hashKey, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { onClientCacheReset } from "@/lib/client-cache/generation";

let fetched = new WeakMap<QueryClient, Set<string>>();
onClientCacheReset(() => {
  fetched = new WeakMap();
});

export function markClientQueryFetched(queryClient: QueryClient, queryKey: QueryKey): void {
  const keys = fetched.get(queryClient) ?? new Set<string>();
  keys.add(hashKey(queryKey));
  fetched.set(queryClient, keys);
}

export function wasClientQueryFetched(queryClient: QueryClient, queryKey: QueryKey): boolean {
  return fetched.get(queryClient)?.has(hashKey(queryKey)) ?? false;
}
