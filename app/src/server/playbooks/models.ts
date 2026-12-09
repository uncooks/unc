import { groupCatalogModels, isFamilyEntry, type AdapterOption } from "@/lib/available-adapters";
import { RUNTIME_MODEL_TIERS, type RuntimeModelTier } from "@/lib/adapter-types";
import type { AgentConfig } from "@/server/db/json-types";
import { MANAGER_DEFAULT_AGENT } from "@/server/engine/manager";

/** How much a playbook role needs from its model: the tiers runtimes advertise. */
export const PLAYBOOK_ROLE_TIERS = RUNTIME_MODEL_TIERS;
export type PlaybookRoleTier = RuntimeModelTier;

/**
 * The agent config for a role of `tier`, from what the account's runtimes
 * advertise. Adapters are taken in catalog order, each adapter's models in
 * picker order; the first family alias of that tier wins, else the first
 * model of that tier. No model of that tier: the first model of the first
 * adapter that has any. No models at all: the Manager's default.
 */
export function resolveTierAgent(
  adapters: readonly AdapterOption[],
  tier: PlaybookRoleTier,
): AgentConfig {
  const catalog = adapters.flatMap((adapter) =>
    groupCatalogModels(adapter.models).map((model) => ({ type: adapter.id, model })),
  );
  const tiered = catalog.filter(({ model }) => model.tier === tier);
  const pick = tiered.find(({ model }) => isFamilyEntry(model)) ?? tiered.at(0) ?? catalog.at(0);
  return pick ? { type: pick.type, model: pick.model.id } : { ...MANAGER_DEFAULT_AGENT };
}
