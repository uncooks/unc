import type { Tx } from "@/server/task-state/tx";
import { connectionMatchesRoutingProvider } from "@/lib/integration-provider";
import {
  listIntegrationProviders,
  type ConnectionOption,
  type EventAvailability,
} from "./registry";

function unknownAvailability(): EventAvailability {
  return {
    state: "unknown",
    reasonCode: "availability_unknown",
    message: "Event availability could not be determined",
    checkedAt: null,
  };
}

/** Capability state is persisted by adapters; reading it never probes the provider. */
export async function connectionEventAvailability(
  tx: Tx,
  input: {
    accountId: string;
    projectId: string;
    authorityKind: string;
    connection: ConnectionOption;
    eventType?: string;
  },
): Promise<Record<string, EventAvailability>> {
  const providers = listIntegrationProviders();
  const provider =
    providers.find((entry) => entry.id === input.connection.provider) ??
    providers.find((entry) =>
      connectionMatchesRoutingProvider(entry.id, input.connection.provider),
    );
  if (!provider) return input.eventType ? { [input.eventType]: unknownAvailability() } : {};
  const types = Object.values(provider.eventTypes).filter(
    (type) =>
      type.loopTrigger !== false &&
      type.authorityKind === input.authorityKind &&
      (!input.eventType || type.type === input.eventType),
  );
  const availability: Record<string, EventAvailability> = {};
  for (const type of types) {
    const readAvailability = type.availability?.bind(type);
    if (!readAvailability) {
      availability[type.type] = {
        state: "available",
        reasonCode: null,
        message: null,
        checkedAt: null,
      };
      continue;
    }
    try {
      // A failed diagnostic must not abort its caller's connection-list transaction.
      availability[type.type] = await tx.transaction((savepoint) =>
        readAvailability(savepoint, input),
      );
    } catch {
      availability[type.type] = unknownAvailability();
    }
  }
  return availability;
}
