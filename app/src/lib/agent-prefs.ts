import { isRuntimeAdapterType, type RuntimeAdapterType } from "@/lib/adapter-types";
import { isJsonObject } from "@/lib/json-value";
import type { JsonObject, JsonValue } from "@/lib/json-value";

export interface AgentPrefs {
  runtimeId: string | null;
  adapterId: RuntimeAdapterType;
  model: string;
  /** Optional reasoning-effort level. Absent = no flag sent, CLI default wins. */
  effort?: string;
}

export const defaultAgentPrefs: AgentPrefs = {
  runtimeId: null,
  adapterId: "claude",
  model: "sonnet",
};

export function parseAgentPrefs(raw: string | null): AgentPrefs {
  if (!raw) return defaultAgentPrefs;
  try {
    const parsed = JSON.parse(raw) as JsonValue;
    const p: JsonObject = isJsonObject(parsed) ? parsed : {};
    const runtimeId = typeof p.runtimeId === "string" ? p.runtimeId : null;
    const adapterId =
      typeof p.adapterId === "string" && isRuntimeAdapterType(p.adapterId)
        ? p.adapterId
        : defaultAgentPrefs.adapterId;
    const model =
      typeof p.model === "string"
        ? p.model
        : typeof p.claudeModel === "string"
          ? p.claudeModel
          : defaultAgentPrefs.model;
    const effort = typeof p.effort === "string" ? p.effort : undefined;
    return { runtimeId, adapterId, model, effort };
  } catch {
    return defaultAgentPrefs;
  }
}

/**
 * Task setup start prefs from the coordinator config and the saved runtime
 * preference, or null while either input is still loading. A runtime
 * preference that failed to load counts as none saved, so Go stays usable.
 */
export function resolveSetupAgentPrefs(input: {
  workflowSettled: boolean;
  savedRuntimePref: { runtimeId: string | null } | undefined;
  savedRuntimePrefFailed: boolean;
  coordinator: { type: string; model: string; effort?: string } | null | undefined;
}): AgentPrefs | null {
  if (!input.workflowSettled) return null;
  if (input.savedRuntimePref === undefined && !input.savedRuntimePrefFailed) return null;
  const coordinator = input.coordinator;
  return {
    runtimeId: input.savedRuntimePref?.runtimeId ?? null,
    adapterId:
      coordinator && isRuntimeAdapterType(coordinator.type)
        ? coordinator.type
        : defaultAgentPrefs.adapterId,
    model: coordinator?.model ?? defaultAgentPrefs.model,
    effort: coordinator?.effort,
  };
}
