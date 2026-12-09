import { useMemo } from "react";
import { trpc } from "@/components/providers";
import { aggregateAvailableAdapters, type AdapterOption } from "@/lib/available-adapters";
export type { AdapterOption } from "@/lib/available-adapters";

/** Cached catalogs for every runtime selectable in this project. */
export function useAvailableAdapters(projectId: string): { adapters: AdapterOption[] } {
  const { data: runtimeList } = trpc.runtime.listForProject.useQuery({ projectId });
  const adapters = useMemo(() => aggregateAvailableAdapters(runtimeList ?? []), [runtimeList]);
  return { adapters };
}
