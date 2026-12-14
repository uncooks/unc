import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { resolveCloudUncoverAvailability, type UncoverAvailability } from "./availability";
import type { UncoverClient } from "./client";
import { createHttpUncoverClient } from "./http-client";

interface UncoverTransport {
  id: string;
  /** Resolve local authorization facts on the supplied database handle. */
  availability: (input: { db: AppDbOrTx; userId: string }) => Promise<UncoverAvailability>;
  client: (input: { db: AppDb; userId: string }) => UncoverClient;
}

interface Registry {
  override?: UncoverTransport;
  sealed: boolean;
}

// The custom server and Next route bundle can load separate copies of this module.
const REGISTRY_KEY = Symbol.for("unc.uncover.transport");

function registry(): Registry {
  const holder = globalThis as { [REGISTRY_KEY]?: Registry };
  return (holder[REGISTRY_KEY] ??= { sealed: false });
}

/** @public Install one downstream transport before any consumer reads the registry. */
export function registerUncoverTransport(transport: UncoverTransport): void {
  const current = registry();
  if (current.sealed) throw new Error("Uncover transport registry is sealed");
  if (current.override) throw new Error("An uncover transport is already registered");
  current.override = {
    id: transport.id,
    availability: transport.availability,
    client: transport.client,
  };
}

const cloudTransport: UncoverTransport = {
  id: "unc-cloud",
  availability: (input) => resolveCloudUncoverAvailability(input),
  client: ({ db, userId }) => createHttpUncoverClient(userId, db),
};

export function uncoverTransport(): Readonly<UncoverTransport> & { isDefault: boolean } {
  const current = registry();
  current.sealed = true;
  return current.override
    ? { ...current.override, isDefault: false }
    : { ...cloudTransport, isDefault: true };
}
