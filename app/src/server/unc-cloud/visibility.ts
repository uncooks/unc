import type { UncCloudSettingValue } from "@/server/db/json-types";
import type { DialOutGate } from "./access";

/** @public Server-derived rendering state for an unc cloud control. */
export type UncCloudVisibility<ExtraReason extends string = never> =
  | { state: "hidden" }
  | { state: "disabled"; reason: "access" | "public_url" | "registration_invalid" | ExtraReason }
  | { state: "enabled" };

interface VisibilityInput {
  clientEnabled: boolean;
  settings: UncCloudSettingValue | null;
  now: Date;
  decision: (gate: DialOutGate) => { allowed: boolean };
  publicOrigin: string | null;
  canCreateRuntime: boolean;
}

function hasWarmCapability(
  feature: "account" | "runtimes" | "uncover",
  settings: UncCloudSettingValue | null,
  now: Date,
): boolean {
  if (!settings?.capabilities || !settings.capabilities_fetched_at) return false;
  const fetchedAt = Date.parse(settings.capabilities_fetched_at);
  return (
    Number.isFinite(fetchedAt) &&
    now.getTime() - fetchedAt <= 2_000 * settings.capabilities.ttlSeconds &&
    settings.capabilities.features[feature]
  );
}

/** @public Evaluate instance-level visibility from supplied facts. */
export function computeUncCloudVisibility(
  feature: "account" | "runtimes",
  input: VisibilityInput,
): UncCloudVisibility;
export function computeUncCloudVisibility(
  feature: "uncover",
  input: VisibilityInput,
): UncCloudVisibility<"feature_off">;
export function computeUncCloudVisibility(
  feature: "account" | "runtimes" | "uncover",
  input: VisibilityInput,
): UncCloudVisibility<"feature_off"> {
  const { clientEnabled, settings, now, decision, publicOrigin, canCreateRuntime } = input;
  if (!clientEnabled) return { state: "hidden" };
  if (feature === "uncover") {
    if (!decision("uncover").allowed) return { state: "disabled", reason: "access" };
    if (!publicOrigin) return { state: "disabled", reason: "public_url" };
    if (!hasWarmCapability(feature, settings, now))
      return { state: "disabled", reason: "feature_off" };
  } else {
    if (!hasWarmCapability(feature, settings, now)) return { state: "hidden" };
    if (!decision(feature).allowed) return { state: "disabled", reason: "access" };
    if (!publicOrigin) return { state: "disabled", reason: "public_url" };
    if (feature === "runtimes" && !canCreateRuntime) return { state: "hidden" };
  }
  if (settings?.registration_invalid_reason)
    return { state: "disabled", reason: "registration_invalid" };
  return { state: "enabled" };
}
