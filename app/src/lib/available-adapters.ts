import type { RuntimeAdapterType } from "@/lib/adapter-types";
import { matchesModelLiteral } from "@/lib/agent-rules";
import type { RuntimeAdapterEntry, RuntimeModelEntry } from "@/server/db/json-types";

export type AdapterModelOption = RuntimeModelEntry;

export interface AdapterOption {
  id: RuntimeAdapterType;
  name: string;
  models: AdapterModelOption[];
}

/** Distinct adapter/model IDs from all supplied catalogs, including offline catalogs. */
export function matchingCatalogModels(
  runtimes: readonly { availableAdapters: readonly RuntimeAdapterEntry[] }[],
  modelMatch: string,
): { adapterId: RuntimeAdapterType; modelId: string }[] {
  return aggregateAvailableAdapters(runtimes)
    .flatMap((adapter) =>
      adapter.models
        .filter((model) => matchesModelLiteral(model.id, modelMatch))
        .map((model) => ({ adapterId: adapter.id, modelId: model.id })),
    )
    .sort((a, b) => a.adapterId.localeCompare(b.adapterId) || a.modelId.localeCompare(b.modelId));
}

/** Cached catalogs include offline runtimes. Efforts intersect per advertised model. */
export function aggregateAvailableAdapters(
  runtimes: readonly { availableAdapters: readonly RuntimeAdapterEntry[] }[],
): AdapterOption[] {
  interface ModelAggregate {
    option: AdapterModelOption;
    efforts: Set<string>;
  }
  const adapters = new Map<
    RuntimeAdapterType,
    { name: string; models: Map<string, ModelAggregate> }
  >();
  for (const runtime of runtimes) {
    for (const adapter of runtime.availableAdapters) {
      const existing = adapters.get(adapter.id) ?? {
        name: adapter.name,
        models: new Map<string, ModelAggregate>(),
      };
      for (const model of adapter.models) {
        const advertised = new Set(model.efforts ?? []);
        const previous = existing.models.get(model.id);
        const efforts = previous
          ? new Set([...previous.efforts].filter((effort) => advertised.has(effort)))
          : advertised;
        existing.models.set(model.id, { option: { ...model }, efforts });
      }
      adapters.set(adapter.id, existing);
    }
  }
  return [...adapters].map(([id, { name, models }]) => ({
    id,
    name,
    models: [...models.values()].map(({ option, efforts }) => ({
      ...option,
      efforts: efforts.size > 0 ? [...efforts] : undefined,
    })),
  }));
}

/** A family alias precedes its concrete versions, with standalone models kept in catalog order. */
export function groupCatalogModels(models: readonly RuntimeModelEntry[]): RuntimeModelEntry[] {
  const groups = new Map<string, RuntimeModelEntry[]>();
  for (const model of models) {
    const key = model.family ?? model.id;
    const group = groups.get(key) ?? [];
    group.push(model);
    groups.set(key, group);
  }
  return [...groups.values()].flatMap((group) =>
    [...group].sort((left, right) => {
      if (left.id === right.id || !left.family || !right.family) return 0;
      if (left.id === left.family) return -1;
      if (right.id === right.family) return 1;
      return (right.version ?? "").localeCompare(left.version ?? "", undefined, { numeric: true });
    }),
  );
}

/** An alias that resolves to a concrete version, as opposed to one of those versions. */
export function isFamilyEntry(model: RuntimeModelEntry): boolean {
  return model.resolvesTo !== undefined || model.family === model.id;
}

export interface ModelSection {
  id: "latest" | "pinned";
  items: string[];
}

/**
 * Family aliases then standalone ids under "latest", every family member
 * under "pinned". OpenCode aliases are provider scoped
 * (`anthropic/opus`), so one family name can appear once per provider.
 */
export function pickerModelSections(models: readonly RuntimeModelEntry[]): ModelSection[] {
  const grouped = groupCatalogModels(models);
  return [
    {
      id: "latest",
      items: [
        ...grouped.filter(isFamilyEntry),
        ...grouped.filter((model) => !model.family && !isFamilyEntry(model)),
      ].map((model) => model.id),
    },
    {
      id: "pinned",
      items: grouped
        .filter((model) => model.family && !isFamilyEntry(model))
        .map((model) => model.id),
    },
  ];
}
