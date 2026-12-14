import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { listIntegrationProviders } from "./registry";

export function projectChannelCoordinates(
  provider: string,
  kind: string,
  coordinates: JsonObject,
): JsonObject {
  return (
    listIntegrationProviders()
      .find((item) => item.id === provider)
      ?.channelKinds?.[kind]?.projectCoordinates?.(coordinates) ?? coordinates
  );
}

/** Read-time projection also covers nested provider coordinates in retained event snapshots. */
export function projectProviderValue(provider: string, value: JsonObject): JsonObject;
export function projectProviderValue(provider: string, value: JsonValue): JsonValue;
export function projectProviderValue(provider: string, value: JsonValue): JsonValue {
  const specs = Object.values(
    listIntegrationProviders().find((item) => item.id === provider)?.channelKinds ?? {},
  ).filter((spec) => typeof spec.projectCoordinates === "function");
  if (!specs.length) return value;
  const visit = (item: JsonValue): JsonValue => {
    if (Array.isArray(item)) return item.map(visit);
    if (!isJsonObject(item)) return item;
    for (const spec of specs) {
      try {
        // Public projection must also recognize retained coordinates with stale authority metadata.
        if (spec.projectCoordinates) return spec.projectCoordinates(item);
      } catch {
        // Non-coordinate payload nodes retain their ordinary provider content.
      }
    }
    return Object.fromEntries(Object.entries(item).map(([key, child]) => [key, visit(child)]));
  };
  return visit(value);
}
