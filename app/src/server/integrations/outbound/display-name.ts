import type { AppDb } from "@/server/db/client";
import type { JsonObject } from "@/lib/json-value";
import type { Tx } from "@/server/task-state/tx";
import { listIntegrationProviders } from "../routing/registry";

/**
 * Display paths never fall back to coordinate formatters or provider identifiers.
 * An unregistered provider or kind reads as `Destination` rather than throwing,
 * so one retained row cannot fail a whole listing.
 */
export async function outboundDisplayName(
  db: AppDb | Tx,
  input: {
    accountId: string;
    projectId: string | null;
    provider: string;
    kind: string;
    coordinates: JsonObject;
  },
): Promise<string> {
  const spec = listIntegrationProviders().find((provider) => provider.id === input.provider)
    ?.channelKinds?.[input.kind]?.outbound;
  const name = (await spec?.resolveDisplayName?.(db, input))?.trim();
  if (name === undefined || name === "") return "Destination";
  return name;
}
