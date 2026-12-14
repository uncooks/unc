import { eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import type { RuntimeAdapterEntry } from "@/server/db/json-types";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Caller holds the accepted runtime session fence and publishes after commit. */
export async function storeRuntimeAdapterCatalog(
  tx: AppDbOrTx,
  runtimeId: string,
  adapters: readonly RuntimeAdapterEntry[],
): Promise<void> {
  await tx.update(runtimes).set({ availableAdapters: adapters }).where(eq(runtimes.id, runtimeId));
}
