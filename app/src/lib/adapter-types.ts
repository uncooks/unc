/** Canonical adapter IDs — shared between server and client code. */
export const RUNTIME_ADAPTER_IDS = ["claude", "codex", "opencode"] as const;
export type RuntimeAdapterType = (typeof RUNTIME_ADAPTER_IDS)[number];

/**
 * Capability tiers a runtime adapter assigns to the models it advertises,
 * most capable first. Playbook roles name one.
 */
export const RUNTIME_MODEL_TIERS = ["frontier", "deep", "fast"] as const;
export type RuntimeModelTier = (typeof RUNTIME_MODEL_TIERS)[number];

export function isRuntimeAdapterType(v: string): v is RuntimeAdapterType {
  return (RUNTIME_ADAPTER_IDS as readonly string[]).includes(v);
}
